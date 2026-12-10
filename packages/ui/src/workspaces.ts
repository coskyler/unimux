import type { SerializedDockview } from "dockview-react";
import { isObject, isWindowRecord, type WindowRecord } from "./windows/registry";
import type { DesktopView, DesktopWorkspace } from "./workspaceHost";
import type { NoticeState, NoticeTransport } from "./windows/attentionLedger";
import { isFocusHistory, type FocusHistory } from "./workspace/focusHistory";

const STORAGE_KEY = "unimux.workspaces.v3";
const SAVE_FAILED = "Unable to save workspaces. Changes may be lost when you close this window.";
const SAVE_CONFLICT = "Workspaces changed in another window. Reload to use the latest saved state.";
const SAVE_LOCKED = "Another window is saving workspaces. This window’s changes won’t be saved.";

export interface Workspace {
  id: string;
  name: string;
  open?: boolean;
  observer?: string | null;
  tabIds?: string[];
  observedWindows?: Record<string, WindowRecord>;
}

export interface WorkspaceShell {
  workspaces: Workspace[];
  activeId: string;
  sidebarVisible: boolean;
  sidebarWidth?: number;
}

export interface WorkspaceBoardState {
  layout?: SerializedDockview;
  focusHistory?: FocusHistory;
  windows: Record<string, WindowRecord>;
}

interface WorkspaceCatalog {
  shell: WorkspaceShell;
  boards: Record<string, WorkspaceBoardState>;
  notices?: Record<string, NoticeState>;
}

const defaultShell: WorkspaceShell = {
  workspaces: [
    { id: "unimux", name: "unimux" },
    { id: "experiments", name: "Experiments" },
    { id: "scratch", name: "Scratch" },
  ],
  activeId: "unimux",
  sidebarVisible: true,
};
const emptyBoard: WorkspaceBoardState = { windows: {} };

function isNoticeState(value: unknown): value is NoticeState {
  const strings = (keys: unknown) => Array.isArray(keys) && keys.every(key => typeof key === "string");
  return isObject(value) && typeof value.workspaceId === "string" && strings(value.unread) &&
    (value.active === undefined || strings(value.active)) &&
    (value.cursor === undefined || Number.isSafeInteger(value.cursor)) &&
    (value.source === undefined || typeof value.source === "string");
}

export function createLayoutId(): string {
  // getRandomValues also works in webviews that treat an app protocol as non-secure.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readCatalog(raw: string | null | undefined): WorkspaceCatalog {
  const fallback = { shell: defaultShell, boards: {} };
  try {
    const saved: unknown = JSON.parse(raw ?? "null");
    if (!isObject(saved) || !isObject(saved.shell) || !Array.isArray(saved.shell.workspaces) || !isObject(saved.boards)) return fallback;
    const { workspaces: entries, activeId, sidebarVisible, sidebarWidth } = saved.shell;
    const workspaces = Array.from(new Map(entries.filter(isWorkspace).map((workspace) => [workspace.id, workspace])).values());
    const active = workspaces.find(({ id }) => id === activeId) ?? workspaces[0];
    if (!active && entries.length) return fallback;
    const boards: WorkspaceCatalog["boards"] = Object.create(null);
    for (const { id } of workspaces) {
      const board = saved.boards[id];
      if (!isObject(board)) continue;
      const { layout, windows, focusHistory } = board;
      boards[id] = {
        layout: isObject(layout) ? layout as unknown as SerializedDockview : undefined,
        windows: isObject(windows) ? Object.fromEntries(Object.entries(windows).filter(
          (entry): entry is [string, WindowRecord] => isWindowRecord(entry[1]),
        )) : {},
        ...(isFocusHistory(focusHistory) && { focusHistory }),
      };
    }
    const notices: Record<string, NoticeState> = Object.create(null);
    if (isObject(saved.notices)) for (const [id, state] of Object.entries(saved.notices)) {
      if (isNoticeState(state) && Object.hasOwn(boards[state.workspaceId]?.windows ?? {}, id)) notices[id] = state;
    }
    return { shell: { workspaces, activeId: active?.id ?? "", sidebarVisible: sidebarVisible !== false,
      sidebarWidth: typeof sidebarWidth === "number" && Number.isSafeInteger(sidebarWidth) && sidebarWidth > 0 ? sidebarWidth : undefined }, boards, notices };
  } catch {
    return fallback;
  }
}

export function createWorkspaceStore(desktop?: DesktopWorkspace) {
  let lastSaved: string | null | undefined;
  if (!desktop) {
    try {
      lastSaved = localStorage.getItem(STORAGE_KEY);
    } catch {
      // The in-memory workspace remains usable when storage is unavailable.
    }
  }
  const catalog: WorkspaceCatalog = desktop
    ? { shell: desktop.view.shell, boards: { [desktop.view.shell.activeId]: desktop.view.board } }
    : readCatalog(lastSaved);
  const listeners = new Set<() => void>();
  const locks = desktop ? undefined : navigator.locks;
  let revision = desktop?.view.revision ?? 0;
  let savedBoard = desktop?.view.board;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writer = !locks;
  let dirty = false;
  let staged = desktop?.view.staged ?? false;
  let switching = false;
  let stagedGroup = desktop?.view.stagedGroup;
  const tasks = new Set<Promise<unknown>>();
  let departing = false;
  let inFlight: Promise<boolean> | undefined;
  let saveError = !desktop && lastSaved === undefined ? SAVE_FAILED : undefined;

  function notify() {
    for (const listener of listeners) listener();
  }

  function setSaveError(error: string | undefined) {
    if (saveError === error) return;
    saveError = error;
    notify();
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (desktop) return flushDesktop(desktop);
    if (!writer) return false;
    if (!dirty) return !saveError;
    try {
      const current = localStorage.getItem(STORAGE_KEY);
      if (lastSaved === undefined || current !== lastSaved) {
        setSaveError(lastSaved === undefined ? SAVE_FAILED : SAVE_CONFLICT);
        return false;
      }
      const snapshot = JSON.stringify(catalog);
      if (snapshot !== lastSaved) localStorage.setItem(STORAGE_KEY, snapshot);
      lastSaved = snapshot;
      dirty = false;
      setSaveError(undefined);
      return true;
    } catch {
      setSaveError(SAVE_FAILED);
      return false;
    }
  }

  function flushDesktop(connection: DesktopWorkspace): Promise<boolean> {
    if (staged || switching) return Promise.resolve(false);
    if (inFlight) return inFlight.then((saved) => saved ? flushDesktop(connection) : false);
    if (!dirty) return Promise.resolve(true);
    const { activeId, sidebarVisible, sidebarWidth } = catalog.shell;
    const board = getBoard(activeId);
    const workspace = activeId && board !== savedBoard ? { id: activeId, revision, board } : undefined;
    dirty = false;
    inFlight = connection.host.save({ sidebarVisible, sidebarWidth, workspace }).then((saved) => {
      revision = saved;
      if (workspace) savedBoard = workspace.board;
      setSaveError(undefined);
      return true;
    }, () => {
      dirty = true;
      setSaveError(SAVE_FAILED);
      return false;
    }).finally(() => { inFlight = undefined; });
    return inFlight.then(saved => saved && dirty ? flushDesktop(connection) : saved);
  }

  function startSaving() {
    if (!locks) return;
    let stopped = false;
    let release: () => void;
    const lifetime = new Promise<void>((resolve) => { release = resolve; });
    // Hold the write lock while the document is active so pagehide can flush synchronously.
    void locks.request(STORAGE_KEY, { ifAvailable: true }, (lock) => {
      if (stopped) return;
      if (!lock) {
        setSaveError(SAVE_LOCKED);
        return;
      }
      writer = true;
      setSaveError(lastSaved === undefined ? SAVE_FAILED : undefined);
      if (timer === undefined) flush();
      return lifetime;
    }).catch(() => {
      if (!stopped) setSaveError(SAVE_FAILED);
    });
    return () => {
      stopped = true;
      writer = false;
      release();
    };
  }

  function checkOutsideSave(event: StorageEvent) {
    if (event.storageArea !== localStorage || (event.key !== STORAGE_KEY && event.key !== null)) return;
    if (localStorage.getItem(STORAGE_KEY) !== lastSaved) setSaveError(SAVE_CONFLICT);
  }

  function scheduleSave() {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(flush, 180);
  }

  function changed() {
    scheduleSave();
    notify();
  }

  function getBoard(id: string) {
    return Object.hasOwn(catalog.boards, id) ? catalog.boards[id]! : emptyBoard;
  }

  function getWindow(workspaceId: string, windowId: string) {
    const { windows } = getBoard(workspaceId);
    return Object.hasOwn(windows, windowId) ? windows[windowId] : undefined;
  }

  function setWindow(workspaceId: string, windowId: string, record: WindowRecord | undefined) {
    if (desktop && workspaceId !== catalog.shell.activeId) return;
    if (getWindow(workspaceId, windowId) === record) return;
    const board = getBoard(workspaceId);
    const windows = { ...board.windows };
    if (record) windows[windowId] = record;
    else delete windows[windowId];
    catalog.boards[workspaceId] = { ...board, windows };
    changed();
  }

  function applyDesktopView(view: DesktopView) {
    catalog.shell = view.shell;
    catalog.boards = view.shell.activeId ? { [view.shell.activeId]: view.board } : {};
    revision = view.revision;
    savedBoard = view.board;
    dirty = false;
    notify();
  }

  const hostNotices = desktop?.host.attention;
  const noticeTransport: NoticeTransport | undefined = hostNotices && {
    ...hostNotices,
    async write(id, revision, state, owner) {
      // The host accepts notices only for committed tabs. A tab can raise one on creation.
      if (getWindow(catalog.shell.activeId, id) && !Object.hasOwn(savedBoard?.windows ?? {}, id)) {
        if (!await flush()) throw new Error("Could not save the tab before its notice");
      }
      return hostNotices.write(id, revision, state, owner);
    },
  };
  return {
    noticeTransport,
    previewNotices: desktop ? undefined : { states: catalog.notices ??= Object.create(null), scheduleSave },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getShell: () => catalog.shell,
    getSaveError: () => saveError,
    updateShell(update: (shell: WorkspaceShell) => WorkspaceShell) {
      catalog.shell = update(catalog.shell);
      changed();
    },
    deletePreviewWorkspace(id: string) {
      const index = catalog.shell.workspaces.findIndex((workspace) => workspace.id === id);
      if (index < 0 || catalog.shell.activeId !== id) return;
      const workspaces = catalog.shell.workspaces.filter((workspace) => workspace.id !== id);
      const activeId = (workspaces[index] ?? workspaces[index - 1])?.id ?? "";
      catalog.shell = { ...catalog.shell, workspaces, activeId };
      delete catalog.boards[id];
      changed();
    },
    getStagedGroup: () => stagedGroup,
    isStaged: () => staged,
    getRevision: (id: string) => id === catalog.shell.activeId ? revision : undefined,
    activateDesktop() {
      if (!staged) return;
      staged = false;
      stagedGroup = undefined;
      notify();
      void flush();
    },
    syncWorkspaceList(workspaces: Workspace[]) {
      if (catalog.shell.activeId && !workspaces.some(({ id }) => id === catalog.shell.activeId)) return;
      catalog.shell = { ...catalog.shell, workspaces };
      notify();
    },
    applyDesktopView,
    async runTask<T>(workspaceId: string, work: (checkpoint: () => Promise<void>) => Promise<T>) {
      if (departing || switching || workspaceId !== catalog.shell.activeId) throw new Error("Workspace is changing");
      const task = work(async () => {
        if (!await flush()) throw new Error("Could not save tab state");
      });
      tasks.add(task);
      try { return await task; } finally { tasks.delete(task); }
    },
    async settle() {
      while (tasks.size) await Promise.allSettled([...tasks]);
      return flush();
    },
    async switchDesktop(action: () => Promise<DesktopView | null>, beforeSwitch: () => void) {
      departing = true;
      try {
        await Promise.allSettled([...tasks]);
        if (!await flush()) return false;
        switching = true;
        const view = await action();
        if (!view) return null;
        beforeSwitch();
        applyDesktopView(view);
        return view;
      } finally {
        switching = false;
        departing = false;
        if (dirty) scheduleSave();
      }
    },
    adoptRevision(id: string, nextRevision: number) {
      if (id === catalog.shell.activeId) revision = nextRevision;
    },
    getBoard,
    getWindow,
    setWindow,
    updateWindow(workspaceId: string, windowId: string, update: (state: WindowRecord["state"]) => WindowRecord["state"]) {
      if (switching) throw new Error("Workspace is changing");
      const record = getWindow(workspaceId, windowId);
      if (!record) throw new Error("Tab no longer belongs to this workspace");
      const state = update(record.state);
      if (state !== record.state) setWindow(workspaceId, windowId, { ...record, state });
    },
    setFocusHistory(id: string, history: FocusHistory) {
      if (id !== catalog.shell.activeId) return;
      const board = getBoard(id);
      if (history === board.focusHistory) return;
      catalog.boards[id] = { ...board, focusHistory: history };
      scheduleSave();
    },
    setLayout(id: string, layout: SerializedDockview, focusHistory: FocusHistory) {
      if (desktop && id !== catalog.shell.activeId) return;
      const { windows } = getBoard(id);
      // Browser saves compare serialized snapshots. Keep field order consistent with readCatalog.
      const board = { layout, windows, focusHistory };
      const removed = Object.keys(windows).filter((windowId) => !Object.hasOwn(layout.panels, windowId));
      if (removed.length) {
        const remaining = { ...windows };
        for (const windowId of removed) delete remaining[windowId];
        catalog.boards[id] = { ...board, windows: remaining };
        changed();
        return;
      }
      catalog.boards[id] = board;
      scheduleSave();
    },
    startSaving,
    checkOutsideSave,
    flush,
  };
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;

function isWorkspace(value: unknown): value is Workspace {
  return isObject(value) && typeof value.id === "string" && /^[a-z0-9-]{1,60}$/.test(value.id) &&
    typeof value.name === "string" && !!value.name.trim();
}
