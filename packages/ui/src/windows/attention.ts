import type { WindowRecord, WindowRegistry } from "./registry";
import type { WorkspaceStore } from "../workspaces";

/** A window kind supplies attention events without knowing how panes are focused or drawn. */
export interface WindowAttentionSource {
  key: string;
  subscribe(notify: (lifetime?: AbortSignal) => void): () => void;
}

export interface WindowAttentionView {
  unread: boolean;
  flash?: number;
}

const QUIET: WindowAttentionView = { unread: false };
interface Entry {
  workspaceId?: string;
  record?: WindowRecord;
  source?: WindowAttentionSource;
  release?: () => void;
  focused: boolean;
  notices: Map<AbortSignal | undefined, () => void>;
  view: WindowAttentionView;
}

/** Owns unread state by stable window ID, not by tab mounting or pane placement. */
export class WindowAttention {
  private entries = new Map<string, Entry>();
  private listeners = new Map<string, Set<() => void>>();
  private token = 0;

  get = (id: string): WindowAttentionView => this.entries.get(id)?.view ?? QUIET;

  subscribe(id: string, listener: () => void) {
    let listeners = this.listeners.get(id);
    if (!listeners) this.listeners.set(id, listeners = new Set());
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(id);
    };
  }

  private entry(id: string) {
    let entry = this.entries.get(id);
    if (!entry) this.entries.set(id, entry = { focused: false, notices: new Map(), view: QUIET });
    return entry;
  }

  private publish(id: string, entry: Entry, view: WindowAttentionView) {
    if (entry.view.unread === view.unread && entry.view.flash === view.flash) return;
    entry.view = view;
    for (const listener of this.listeners.get(id) ?? []) listener();
  }

  /** A notification is unread until acknowledged, or until its optional lifetime
   * ends. Without a lifetime, repeat calls coalesce into one unread notification. */
  requestAttention = (id: string, lifetime?: AbortSignal): void => {
    const entry = this.entries.get(id);
    if (!entry?.record || entry.focused || lifetime?.aborted || entry.notices.has(lifetime)) return;
    const withdraw = () => {
      const detach = entry.notices.get(lifetime);
      if (!detach) return;
      detach();
      entry.notices.delete(lifetime);
      if (!entry.notices.size && this.entries.get(id) === entry) this.publish(id, entry, QUIET);
    };
    entry.notices.set(lifetime, () => lifetime?.removeEventListener("abort", withdraw));
    lifetime?.addEventListener("abort", withdraw, { once: true });
    this.publish(id, entry, { unread: true });
  };

  private clearNotices(entry: Entry) {
    for (const detach of entry.notices.values()) detach();
    entry.notices.clear();
  }

  focus(id: string, focused: boolean) {
    const entry = focused ? this.entry(id) : this.entries.get(id);
    if (!entry || entry.focused === focused) return;
    entry.focused = focused;
    if (focused && entry.view.unread) {
      this.clearNotices(entry);
      this.publish(id, entry, { unread: false, flash: ++this.token });
    } else if (!focused && entry.view.flash !== undefined) this.publish(id, entry, QUIET);
  }

  finishFlash(id: string, token: number) {
    const entry = this.entries.get(id);
    if (entry?.view.flash === token) this.publish(id, entry, QUIET);
  }

  reconcile(workspaceId: string, records: Record<string, WindowRecord>, registry: WindowRegistry) {
    for (const [id, entry] of this.entries) {
      if (entry.workspaceId === workspaceId && !Object.hasOwn(records, id)) this.remove(id, entry);
    }
    for (const [id, record] of Object.entries(records)) {
      const entry = this.entry(id);
      entry.workspaceId = workspaceId;
      if (entry.record === record) continue;
      entry.record = record;
      const source = registry.resolve(record)?.attention;
      if (source?.key === entry.source?.key) continue;
      const release = entry.release;
      entry.source = source;
      entry.release = undefined;
      this.clearNotices(entry);
      release?.();
      this.publish(id, entry, QUIET);
      if (source) entry.release = source.subscribe(lifetime => {
        // Late notifications from a replaced source cannot mark its successor unread.
        if (this.entries.get(id) === entry && entry.source === source) this.requestAttention(id, lifetime);
      });
    }
  }

  retainWorkspaces(ids: ReadonlySet<string>) {
    for (const [id, entry] of this.entries) {
      if (entry.workspaceId && !ids.has(entry.workspaceId)) this.remove(id, entry);
    }
  }

  private remove(id: string, entry: Entry) {
    this.entries.delete(id);
    this.clearNotices(entry);
    entry.release?.();
    if (entry.view !== QUIET) for (const listener of this.listeners.get(id) ?? []) listener();
  }

  dispose() {
    for (const [id, entry] of this.entries) this.remove(id, entry);
  }
}

/** Follow window records rather than mounted React views. In the desktop shell,
 * keep previously visited workspaces observed until another native window owns
 * them, or they are deleted. The preview already has all boards in memory. */
export function bindWindowAttention(attention: WindowAttention, store: WorkspaceStore, registry: WindowRegistry, desktop: boolean) {
  const sync = () => {
    const { activeId, workspaces } = store.getShell();
    const owned = workspaces.filter(workspace => !desktop || workspace.id === activeId || !workspace.open);
    attention.retainWorkspaces(new Set(owned.map(workspace => workspace.id)));
    for (const { id } of owned) {
      if (!desktop || id === activeId) attention.reconcile(id, store.getBoard(id).windows, registry);
    }
  };
  sync();
  const unsubscribe = store.subscribe(sync);
  return () => { unsubscribe(); attention.dispose(); };
}
