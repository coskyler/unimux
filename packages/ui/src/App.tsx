import { arrayMove } from "@dnd-kit/sortable";
import { TooltipProvider } from "./design/Tooltip";
import { bindShortcuts } from "./shortcuts/commands";
import { ProviderUsage } from "./providers/ProviderUsage";
import { openSettings } from "./settings/host";
import { bindWorkspaceControl } from "./workspaceControl";
import type { AgentClient } from "./agentClient/client";
import { PanelLeft, PanelLeftClose, Plus, Settings } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type CSSProperties } from "react";
import { Button, IconButton } from "./design/Button";
import { ResizeDivider } from "./design/ResizeDivider";
import { WorkspaceBoard } from "./WorkspaceBoard";
import { WorkspaceSidebar } from "./WorkspaceSidebar";
import type { OpenWindow, WindowConfiguration } from "./windows/configuration";
import { bindWorkspaceObservers } from "./workspace/observation";
import { WorkspaceWorkingAgents } from "./workspace/workingAgents";
import { WorkspaceIndicators } from "./workspace/WorkspaceIndicators";
import { WindowAttention } from "./windows/attention";
import { WindowApiContext } from "./windows/api";
import type { WorkspaceCommands } from "./workspaceDock";
import type { DesktopView, DesktopWorkspace, MovePane } from "./workspaceHost";
import { createLayoutId, createWorkspaceStore } from "./workspaces";
import type { Workspace } from "./workspaces";
import { isMac, limitSelectAll } from "./keyboard";
import { clearSelectionOnPress } from "./selection";
import { type NativeWindowFocus, WorkspaceFocus } from "./workspace/focus";

interface TauriWindowApi {
  window: {
    getCurrentWindow(): NativeWindowFocus & { setTitle(title: string): Promise<void> };
  };
}

const nativeWindow = (window as Window & { __TAURI__?: TauriWindowApi }).__TAURI__?.window.getCurrentWindow();
const nativeChrome = nativeWindow && isMac ? "macos" :
  nativeWindow && /^Win/.test(navigator.platform) ? "windows" : undefined;

export function App({ windows, headerActions, desktop, agentClient }: {
  windows: WindowConfiguration;
  headerActions?: ReactNode;
  desktop?: DesktopWorkspace;
  agentClient?: AgentClient;
}) {
  const [store] = useState(() => createWorkspaceStore(desktop));
  const host = desktop?.host;
  const activeBoard = useRef<WorkspaceCommands | undefined>(undefined);
  const [focus] = useState(() => new WorkspaceFocus(() => {
    const board = activeBoard.current;
    if (board && board.workspaceId === store.getShell().activeId && !store.isStaged()) return board.api;
  }));
  useLayoutEffect(() => focus.observeWindow(nativeWindow), [focus]);
  const focused = useSyncExternalStore(focus.subscribe, focus.isWindowFocused);
  const [attention] = useState(() => new WindowAttention(focus.getActiveTabId, store.noticeTransport, store.previewNotices, desktop?.view.notices));
  const [workingCounts, setWorkingCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const noticeCounts = useSyncExternalStore(attention.subscribe, attention.workspaceTotals);
  useLayoutEffect(() => {
    const working = agentClient && new WorkspaceWorkingAgents(agentClient, windows.registry, setWorkingCounts, host?.label);
    return bindWorkspaceObservers(attention, store, windows.registry, !!host, working);
  }, [attention, store, windows.registry, agentClient, host]);
  const { workspaces, activeId, sidebarVisible, sidebarWidth } = useSyncExternalStore(store.subscribe, store.getShell);
  const sidebar = useRef<HTMLElement>(null);
  const [dragWidth, setDragWidth] = useState<number>();
  const saveError = useSyncExternalStore(store.subscribe, store.getSaveError);
  const [editingId, setEditingId] = useState<string>();
  const [boardReady, setBoardReady] = useState(() => !store.getShell().activeId);
  const [moving, setMoving] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const activeAction = useRef<Promise<void> | undefined>(undefined);
  const pendingCatalogEdit = useRef(Promise.resolve());
  const workspaceRefresh = useRef(0);
  useEffect(() => {
    if (host && agentClient) return bindWorkspaceControl(agentClient, host, store, windows, () => activeBoard.current);
  }, [agentClient, host, store, windows]);
  const active = workspaces.find(({ id }) => id === activeId);
  const appTitle = active?.name ?? "unimux";

  useEffect(() => {
    // Window components handle their own shortcuts before this document-wide fallback.
    window.addEventListener("keydown", limitSelectAll);
    document.addEventListener("pointerdown", clearSelectionOnPress, true);
    return () => {
      window.removeEventListener("keydown", limitSelectAll);
      document.removeEventListener("pointerdown", clearSelectionOnPress, true);
    };
  }, []);

  useEffect(() => {
    if (!nativeWindow) return;

    function suppressContextMenu(event: MouseEvent) {
      event.preventDefault();
    }
    function suppressReload(event: KeyboardEvent) {
      const reloadModifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!event.altKey && (event.key === "F5" || (reloadModifier && event.key.toLowerCase() === "r"))) {
        event.preventDefault();
      }
    }

    // Handle the default after Dockview has had a chance to open its tab menu.
    window.addEventListener("contextmenu", suppressContextMenu);
    window.addEventListener("keydown", suppressReload, true);
    return () => {
      window.removeEventListener("contextmenu", suppressContextMenu);
      window.removeEventListener("keydown", suppressReload, true);
    };
  }, []);

  useEffect(() => {
    document.title = appTitle;
    void nativeWindow?.setTitle(appTitle).catch((error: unknown) => {
      console.warn("Could not update the window title", error);
    });
  }, [appTitle]);

  useEffect(() => {
    if (host) return;
    let stopSaving = store.startSaving();
    function saveOnExit() {
      activeBoard.current?.capture();
      store.flush();
      stopSaving?.();
      stopSaving = undefined;
    }
    function resumeSaving(event: PageTransitionEvent) {
      if (event.persisted) stopSaving = store.startSaving();
    }
    window.addEventListener("pagehide", saveOnExit);
    window.addEventListener("pageshow", resumeSaving);
    window.addEventListener("storage", store.checkOutsideSave);
    return () => {
      stopSaving?.();
      window.removeEventListener("pagehide", saveOnExit);
      window.removeEventListener("pageshow", resumeSaving);
      window.removeEventListener("storage", store.checkOutsideSave);
    };
  }, [host, store]);

  const changeSidebar = useCallback(() => {
    if (activeAction.current) return;
    store.updateShell((shell) => ({ ...shell, sidebarVisible: !shell.sidebarVisible }));
  }, [store]);

  const setBoard = useCallback((board?: WorkspaceCommands) => {
    activeBoard.current = board;
    focus.changed();
    if (board && host) setBoardReady(true);
  }, [focus, host]);
  const openWindow = useCallback<OpenWindow>((record, placement) => activeBoard.current?.open(record, placement), []);
  const windowApi = useMemo(() => ({ open: openWindow, requestAttention: attention.requestAttention }), [openWindow, attention]);

  const leaveWorkspace = useCallback(() => {
    activeBoard.current?.capture();
    setBoard();
  }, [setBoard]);

  const runAction = useCallback((action: () => Promise<unknown>) => {
    if (activeAction.current) return;
    setActionError(undefined);
    setMoving(true);
    activeAction.current = Promise.resolve().then(action).then(() => {}, (error: unknown) => {
      setActionError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      activeAction.current = undefined;
      setMoving(false);
    });
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    if (!host || store.isStaged()) return;
    const sequence = ++workspaceRefresh.current;
    // A catalog event can arrive while a newer local reorder is still queued.
    await pendingCatalogEdit.current;
    if (sequence !== workspaceRefresh.current) return;
    const workspaces = await host.workspaces();
    if (sequence === workspaceRefresh.current) store.syncWorkspaceList(workspaces);
  }, [host, store]);

  const switchDesktop = useCallback((action: () => Promise<DesktopView | null>, afterSwitch?: (id: string) => void) => {
    runAction(async () => {
      activeBoard.current?.capture();
      const view = await store.switchDesktop(async () => {
        if (!await attention.settle()) throw new Error("Unable to save unread notices.");
        return action();
      }, setBoard);
      if (view) afterSwitch?.(view.shell.activeId);
      await refreshWorkspaces();
    });
  }, [attention, refreshWorkspaces, runAction, setBoard, store]);

  const closeLastTab = useCallback((id: string) => {
    if (activeAction.current || store.getShell().activeId !== id) return;
    if (!host) {
      setBoard();
      store.deletePreviewWorkspace(id);
      return;
    }
    runAction(async () => {
      activeBoard.current?.capture();
      const replacement = await store.switchDesktop(() => {
        const revision = store.getRevision(id);
        if (revision === undefined) throw new Error("The active workspace changed.");
        return host.deleteWorkspace(id, revision);
      }, setBoard);
      if (replacement) await refreshWorkspaces();
    });
  }, [host, refreshWorkspaces, runAction, setBoard, store]);

  const movePane = useCallback<MovePane>(async (request) => {
    if (!host) throw new Error("Moving panes to new windows requires the desktop app.");
    if (!await attention.settle()) throw new Error("Unable to save unread notices.");
    const result = await host.detachPane(request);
    if (typeof result === "number") return result;
    setBoard();
    store.applyDesktopView(result);
    return result.revision;
  }, [attention, host, setBoard, store]);

  const selectWorkspace = useCallback((id: string) => {
    if (id === store.getShell().activeId) return;
    if (host) {
      switchDesktop(() => host.openWorkspace(id));
    } else {
      leaveWorkspace();
      store.updateShell((shell) => ({ ...shell, activeId: id }));
    }
  }, [host, leaveWorkspace, store, switchDesktop]);

  useEffect(() => {
    if (!host || !boardReady) return;
    let disposed = false;
    let closing = false;
    const cleanups: (() => void)[] = [];

    function report(error: unknown) {
      if (!disposed) setActionError(error instanceof Error ? error.message : String(error));
    }

    async function saveForExit() {
      setExiting(true);
      await activeAction.current;
      await pendingCatalogEdit.current;
      activeBoard.current?.capture();
      if (!await store.settle()) return false;
      const saved = await attention.settle();
      if (!saved) report("Unable to save unread notices.");
      return saved;
    }

    const subscriptions = [
      host.listen("desktop-catalog-changed", () => void refreshWorkspaces().catch(report)),
      host.listen("desktop-activated", () => {
        store.activateDesktop();
        void refreshWorkspaces().catch(report);
      }),
      host.listen("desktop-close-requested", () => {
        if (closing) return;
        closing = true;
        void saveForExit().then((saved) => {
          if (saved) return host.closeWindow();
        }).catch(report).finally(() => { closing = false; setExiting(false); });
      }),
      host.listen("desktop-quit-requested", (requestId) => {
        void saveForExit().then((saved) => host.quitReady(requestId, saved)).catch(error => { setExiting(false); report(error); });
      }),
      host.listen("desktop-quit-cancelled", reason => { setExiting(false); report(reason); }),
    ];
    void Promise.all(subscriptions.map((subscription) => subscription.then((unlisten) => {
      if (disposed) unlisten();
      else cleanups.push(unlisten);
    }))).then(() => {
      if (disposed) return;
      const id = store.getShell().activeId;
      activeBoard.current?.capture();
      return host.ready(store.getBoard(id)).then(() => refreshWorkspaces().catch(report));
    }).catch(error => {
      if (disposed) return;
      report(error);
      void host.startupFailed().catch(console.error);
    });
    return () => {
      disposed = true;
      workspaceRefresh.current++;
      for (const unlisten of cleanups) unlisten();
    };
  }, [attention, boardReady, host, refreshWorkspaces, store]);

  const createWorkspace = useCallback(() => {
    if (activeAction.current || exiting || document.querySelector("dialog[open]")) return;
    if (host) {
      if (!store.getShell().sidebarVisible) store.updateShell((shell) => ({ ...shell, sidebarVisible: true }));
      switchDesktop(host.createWorkspace, setEditingId);
      return;
    }
    const names = new Set(store.getShell().workspaces.map(({ name }) => name));
    let number = 1;
    while (names.has(`Workspace ${number}`)) number++;
    const workspace: Workspace = { id: createLayoutId(), name: `Workspace ${number}` };
    leaveWorkspace();
    store.updateShell((shell) => ({
      ...shell, workspaces: [...shell.workspaces, workspace], activeId: workspace.id, sidebarVisible: true,
    }));
    setEditingId(workspace.id);
  }, [exiting, host, leaveWorkspace, store, switchDesktop]);

  const showSettings = useCallback(() => {
    void openSettings().catch(error => setActionError(String(error)));
  }, []);

  const shortcutsEnabled = useCallback(() =>
    !activeAction.current && !exiting && !document.querySelector("dialog[open]"), [exiting]);
  const boardForShortcut = useCallback(() => shortcutsEnabled() ? activeBoard.current : undefined, [shortcutsEnabled]);

  useEffect(() => bindShortcuts({
    openSettings: showSettings,
    quit: host && !exiting ? () => void host.quit().catch(error => setActionError(String(error))) : undefined,
    toggleSidebar: changeSidebar,
    newTab: () => boardForShortcut()?.openDefault(),
    closeFocusedTab: () => boardForShortcut()?.closeFocusedTab(),
    splitRight: () => boardForShortcut()?.openDefault({ direction: "right" }),
    splitBelow: () => boardForShortcut()?.openDefault({ direction: "below" }),
    newWorkspace: createWorkspace,
    newWindow() {
      if (!host || exiting || document.querySelector("dialog[open]")) return;
      runAction(host.newWindow);
    },
  }, { host }), [boardForShortcut, changeSidebar, createWorkspace, exiting, host, runAction, showSettings]);

  useEffect(() => {
    function cycleWorkspace(offset: -1 | 1) {
      const { activeId, workspaces } = store.getShell();
      const index = workspaces.findIndex(workspace => workspace.id === activeId);
      if (index >= 0) selectWorkspace(workspaces[(index + offset + workspaces.length) % workspaces.length]!.id);
    }
    return bindShortcuts({
      focusPaneLeft: () => activeBoard.current?.focusPane("left"),
      focusPaneRight: () => activeBoard.current?.focusPane("right"),
      focusPaneUp: () => activeBoard.current?.focusPane("up"),
      focusPaneDown: () => activeBoard.current?.focusPane("down"),
      previousTab: () => activeBoard.current?.cycleTab(-1),
      nextTab: () => activeBoard.current?.cycleTab(1),
      previousWorkspace: () => cycleWorkspace(-1),
      nextWorkspace: () => cycleWorkspace(1),
      workspaceByNumber: key => {
        const workspace = store.getShell().workspaces[Number(key) - 1];
        if (workspace) selectWorkspace(workspace.id);
      },
    }, { capture: true, enabled: () => shortcutsEnabled() && !store.isStaged() && !document.querySelector(".popup-surface") });
  }, [selectWorkspace, shortcutsEnabled, store]);

  function editCatalog(edit: () => Promise<void>) {
    const report = (error: unknown) => setActionError(error instanceof Error ? error.message : String(error));
    setActionError(undefined);
    pendingCatalogEdit.current = pendingCatalogEdit.current.then(edit).catch(report);
    void refreshWorkspaces().catch(report);
  }

  function reorderWorkspace(id: string, targetId: string) {
    const current = store.getShell().workspaces;
    const from = current.findIndex(workspace => workspace.id === id);
    const to = current.findIndex(workspace => workspace.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const ordered = arrayMove(current, from, to);
    if (host) {
      store.syncWorkspaceList(ordered);
      editCatalog(() => host.reorderWorkspace(id, ordered[to + 1]?.id ?? null));
    } else {
      store.updateShell(shell => ({ ...shell, workspaces: ordered }));
    }
  }

  function renameWorkspace(id: string, name: string) {
    if (host) {
      editCatalog(() => host.renameWorkspace(id, name));
      return;
    }
    store.updateShell((shell) => ({
      ...shell,
      workspaces: shell.workspaces.map((workspace) => workspace.id === id ? { ...workspace, name } : workspace),
    }));
  }

  const toggleLabel = sidebarVisible ? "Hide sidebar" : "Show sidebar";
  const width = dragWidth ?? sidebarWidth;
  return (
    <TooltipProvider><WindowApiContext value={windowApi}>
      <div className="app" data-window-focused={focused} data-sidebar={sidebarVisible ? "visible" : "hidden"} data-native-chrome={nativeChrome} inert={moving || exiting}
        style={width === undefined ? undefined : { "--workspace-sidebar-width": `${width}px` } as CSSProperties}>
        <header className="app-chrome" data-tauri-drag-region="">
          <h1 data-tauri-drag-region="">{appTitle}</h1>
          <IconButton
            className="sidebar-toggle"
            aria-label={toggleLabel}
            aria-controls="workspace-sidebar"
            aria-expanded={sidebarVisible}
            onClick={changeSidebar}
          >
            {sidebarVisible ? <PanelLeftClose size={14} /> : <PanelLeft size={14} />}
          </IconButton>
          <IconButton aria-label="New workspace" onClick={createWorkspace}>
            <Plus size={14}/>
          </IconButton>
          <WorkspaceIndicators working={workingCounts.get(activeId) ?? 0} notices={noticeCounts.get(activeId) ?? 0} />
          {headerActions}
          <div className="app-chrome-end">
            <ProviderUsage />
            <IconButton aria-label="Settings" onClick={showSettings}><Settings size={14} /></IconButton>
          </div>
        </header>
        <WorkspaceSidebar
          ref={sidebar}
          workingCounts={workingCounts}
          noticeCounts={noticeCounts}
          workspaces={workspaces}
          activeId={activeId}
          visible={sidebarVisible}
          moving={moving}
          editingId={editingId}
          onEdit={setEditingId}
          onRename={renameWorkspace}
          onReorder={reorderWorkspace}
          onSelect={selectWorkspace}
        />
        {sidebarVisible && <ResizeDivider className="workspace-divider" target={sidebar} label="Resize workspace sidebar"
          onPreview={setDragWidth} onCommit={width => {
            if (!activeAction.current && !exiting) store.updateShell(shell => ({ ...shell, sidebarWidth: Math.round(width) }));
          }}/>}
        {active ? (
          <WorkspaceBoard
            key={active.id}
            focus={focus}
            workspaceId={active.id}
            store={store}
            windows={windows}
            attention={attention}
            onReady={setBoard}
            onCloseLastTab={closeLastTab}
            detachPane={host ? movePane : undefined}
            runAction={runAction}
          />
        ) : (
          <main className="workspace-board" aria-label="Workspace layout">
            <div className="empty-workspace">
              <h2>Create a workspace</h2>
              <Button variant="primary" onClick={createWorkspace}>New workspace</Button>
            </div>
          </main>
        )}
        {(actionError ?? saveError) && <p className="workspace-save-error" role="alert">{actionError ?? saveError}</p>}
      </div>
    </WindowApiContext></TooltipProvider>
  );
}
