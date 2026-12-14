import type { WindowRecord, WindowRegistry } from "./registry";
import { createLayoutId } from "../workspaces";
import { AttentionLedger, type NoticeRecord, type NoticeState, type NoticeTransport, type PreviewNotices } from "./attentionLedger";

/** A source publishes its current conditions and the sequence of its latest one-shot notice. */
export interface AttentionFacts {
  active: string[];
  sequence: number;
  latestNotice?: number;
}
export interface WindowAttentionSource {
  key: string;
  subscribe(notify: (facts: AttentionFacts) => void): () => void;
}
interface Entry {
  workspaceId: string;
  record: WindowRecord;
  source?: WindowAttentionSource;
  release?: () => void;
}
// Coalesce one-shot notices, but give each occurrence its own acknowledgment identity.
function latestNotice(keys: string[], key: string) {
  return [...keys.filter(existing => !existing.startsWith("notice:")), key];
}
const quiet = { count: 0, flash: undefined as number | undefined };
function empty(workspaceId: string): NoticeState { return { workspaceId, unread: [] }; }

export class WindowAttention {
  private entries = new Map<string, Entry>();
  private views = new Map<string, typeof quiet>();
  private listeners = new Set<() => void>();
  private lifetimes = new Map<string, Map<AbortSignal, { key: string; detach: () => void }>>();
  private token = 0;
  private totals = new Map<string, number>();
  private membership = new Map<string, string>();
  private ledger: AttentionLedger;
  constructor(private activeTab: () => string | undefined, private transport?: NoticeTransport, preview?: PreviewNotices, initial?: NoticeRecord[]) {
    this.ledger = new AttentionLedger(id => this.publish(id), transport, preview, initial);
    for (const [id, state] of this.ledger.entries()) {
      if (state.unread.length) this.views.set(id, { count: state.unread.length, flash: undefined });
    }
    this.updateTotals();
  }
  start() { void this.ledger.start(); }
  settle() { return this.ledger.settle(); }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get = (id: string) => this.views.get(id) ?? quiet;
  workspaceCount = (id: string) => this.totals.get(id) ?? 0;
  workspaceTotals = (): ReadonlyMap<string, number> => this.totals;

  private updateTotals() {
    const totals = new Map<string, number>();
    const seen = new Set<string>();
    for (const [tab, state] of this.ledger.entries()) {
      if (!state.unread.length) continue;
      const id = this.membership.get(tab) ?? state.workspaceId;
      for (const key of state.unread) {
        const occurrence = JSON.stringify([id, state.source, key]);
        if (seen.has(occurrence)) continue;
        seen.add(occurrence);
        totals.set(id, (totals.get(id) ?? 0) + 1);
      }
    }
    if (totals.size !== this.totals.size || [...totals].some(([id, count]) => this.totals.get(id) !== count)) {
      this.totals = totals;
    }
  }
  private notify() { for (const listener of this.listeners) listener(); }
  private publish(id: string, flash = this.get(id).flash) {
    const unread = this.ledger.get(id)?.unread;
    const count = unread?.length ?? 0;
    const signals = this.lifetimes.get(id);
    if (signals) {
      for (const [signal, { key, detach }] of signals) {
        if (unread?.includes(key)) continue;
        detach();
        signals.delete(signal);
      }
      if (!signals.size) this.lifetimes.delete(id);
    }
    if (count || flash) this.views.set(id, { count, flash });
    else this.views.delete(id);
    this.updateTotals();
    this.notify();
  }

  requestAttention = (id: string, lifetime?: AbortSignal): void => {
    const workspaceId = this.entries.get(id)?.workspaceId ?? this.membership.get(id);
    if (!workspaceId || this.activeTab() === id || lifetime?.aborted) return;
    const key = (lifetime ? "signal:" : "notice:") + createLayoutId();
    if (lifetime) {
      const signals = this.lifetimes.get(id) ?? new Map<AbortSignal, { key: string; detach: () => void }>();
      if (signals.has(lifetime)) return;
      const withdraw = () => {
        signals.delete(lifetime);
        if (!signals.size) this.lifetimes.delete(id);
        this.ledger.update(id, state => state?.unread.includes(key)
          ? { ...state, unread: state.unread.filter(notice => notice !== key) } : state);
      };
      lifetime.addEventListener("abort", withdraw, { once: true });
      signals.set(lifetime, { key, detach: () => lifetime.removeEventListener("abort", withdraw) });
      this.lifetimes.set(id, signals);
    }
    this.ledger.update(id, state => {
      const current = state ?? empty(workspaceId);
      if (current.unread.includes(key)) return current;
      return { ...current, unread: lifetime ? [...current.unread, key] : latestNotice(current.unread, key) };
    });
  };

  acknowledge(id: string) {
    const current = this.ledger.get(id);
    if (!current?.unread.length) return;
    const seen = new Set(current.unread);
    this.views.set(id, { count: 0, flash: ++this.token });
    // Mirrored tabs observe the same occurrence. Manual requests have independent IDs.
    const workspace = this.membership.get(id) ?? current.workspaceId;
    const clearSeen = (state: NoticeState | null) => {
      if (state?.source !== current.source || !state?.unread.some(key => seen.has(key))) return state;
      return { ...state, unread: state.unread.filter(key => !seen.has(key)) };
    };
    this.ledger.update(id, clearSeen);
    if (!current.source) return;
    for (const [tab, state] of this.ledger.entries()) {
      if (tab !== id && state.source === current.source && (this.membership.get(tab) ?? state.workspaceId) === workspace) {
        this.ledger.update(tab, clearSeen);
      }
    }
  }
  finishFlash(id: string, token = this.get(id).flash) {
    if (token === undefined || this.get(id).flash !== token) return;
    this.views.delete(id);
    this.publish(id);
  }

  private observe(id: string, entry: Entry, facts: AttentionFacts) {
    if (this.entries.get(id) !== entry) return;
    const activeId = this.activeTab();
    const active = activeId ? this.entries.get(activeId) : undefined;
    const focused = activeId === id || (active?.workspaceId === entry.workspaceId && active.source?.key === entry.source!.key);
    this.ledger.update(id, state => {
      const source = entry.source!.key;
      const current = state && (!state.source || state.source === source) ? state : empty(entry.workspaceId);
      if (current.cursor !== undefined && facts.sequence < current.cursor) return state;
      const previous = current.active ?? [];
      const live = facts.active;
      const next = current.unread.filter(key => !key.startsWith("condition:") || live.includes(key.slice("condition:".length)));
      if (!focused) {
        for (const key of live) if (!previous.includes(key)) next.push("condition:" + key);
      }
      if (current.source === source && current.cursor === facts.sequence && previous.length === live.length && previous.every((key, i) => key === live[i])) return state;
      const unread = !focused && current.cursor !== undefined && facts.latestNotice !== undefined && facts.latestNotice > current.cursor
        ? latestNotice(next, `notice:${source}:${facts.latestNotice}`) : next;
      return { ...current, workspaceId: entry.workspaceId, source, cursor: facts.sequence, active: live, unread };
    }, entry.workspaceId);
  }

  reconcile(workspaceId: string, records: Record<string, WindowRecord>, registry: WindowRegistry) {
    for (const [id, entry] of this.entries) {
      if (entry.workspaceId === workspaceId && !Object.hasOwn(records, id)) {
        this.release(id);
        if (!this.transport) this.ledger.update(id, () => null);
      }
    }
    for (const [id, record] of Object.entries(records)) {
      const old = this.entries.get(id);
      if (old?.record === record && old.workspaceId === workspaceId) continue;
      const source = registry.resolve(record)?.attention;
      if (old && old.source?.key === source?.key) {
        old.record = record; old.workspaceId = workspaceId;
        continue;
      }
      this.release(id);
      const entry: Entry = { workspaceId, record, source };
      this.entries.set(id, entry);
      if (old) this.ledger.update(id, () => null, workspaceId);
      if (source) entry.release = source.subscribe(facts => this.observe(id, entry, facts));
    }
  }
  setMembership(membership: Map<string, string>) {
    this.membership = membership;
    this.updateTotals();
    this.notify();
  }
  retainWorkspaces(ids: ReadonlySet<string>) {
    for (const [id, entry] of this.entries) {
      if (ids.has(entry.workspaceId)) continue;
      this.release(id);
      if (!this.transport) this.ledger.update(id, () => null);
    }
  }
  private release(id: string) {
    const entry = this.entries.get(id);
    this.finishFlash(id);
    this.entries.delete(id);
    entry?.release?.();
  }
  dispose() {
    for (const id of this.entries.keys()) this.release(id);
    for (const signals of this.lifetimes.values()) for (const { detach } of signals.values()) detach();
    this.lifetimes.clear();
    this.ledger.dispose();
  }
}
