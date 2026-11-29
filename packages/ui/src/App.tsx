import { AppWindow, Folder, FolderOpen, PanelLeft, PanelLeftClose, Pencil, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, IconButton } from "./design/Button";
import { Dialog } from "./design/Dialog";
import { WorkspaceBoard } from "./WorkspaceBoard";
import { appWindows } from "./windows/appWindows";
import type { OpenWindow, WindowConfiguration } from "./windows/configuration";
import { OpenWindowContext } from "./windows/openWindow";
import type { WorkspaceCommands } from "./workspaceDock";
import type { DesktopView, DesktopWorkspace, MovePane } from "./workspaceHost";
import { createLayoutId, createWorkspaceStore } from "./workspaces";
import type { Workspace } from "./workspaces";

type WorkspaceEditor = { mode: "create" } | { mode: "rename"; workspace: Workspace };
const isMac = /Mac/.test(navigator.platform);

interface TauriWindowApi {
  window: {
    getCurrentWindow(): { setTitle(title: string): Promise<void> };
  };
}

const nativeWindow = (window as Window & { __TAURI__?: TauriWindowApi }).__TAURI__?.window.getCurrentWindow();
const nativeChrome = nativeWindow && isMac ? "macos" :
  nativeWindow && /^Win/.test(navigator.platform) ? "windows" : undefined;

export function App({ windows = appWindows, headerActions, desktop }: {
  windows?: WindowConfiguration;
  headerActions?: ReactNode;
  desktop?: DesktopWorkspace;
}) {
  const [store] = useState(() => createWorkspaceStore(desktop));
  const host = desktop?.host;
  const { workspaces, activeId, sidebarVisible } = useSyncExternalStore(store.subscribe, store.getShell);
  const saveError = useSyncExternalStore(store.subscribe, store.getSaveError);
  const [editor, setEditor] = useState<WorkspaceEditor>();
  const [boardReady, setBoardReady] = useState(() => !store.getShell().activeId);
  const [moving, setMoving] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const activeAction = useRef<Promise<void> | undefined>(undefined);
  const workspaceRefresh = useRef(0);
  const activeBoard = useRef<WorkspaceCommands | undefined>(undefined);
  const active = workspaces.find(({ id }) => id === activeId);
  const appTitle = active?.name ?? "unimux";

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

  useEffect(() => {
    function toggleSidebar(event: KeyboardEvent) {
      if (event.code !== "KeyB" || event.repeat || event.defaultPrevented ||
        event.altKey || event.shiftKey || (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) ||
        document.querySelector("dialog[open]")) return;
      event.preventDefault();
      changeSidebar();
    }
    window.addEventListener("keydown", toggleSidebar);
    return () => window.removeEventListener("keydown", toggleSidebar);
  }, [changeSidebar]);

  const onBoardReady = useCallback((commands: WorkspaceCommands) => {
    activeBoard.current = commands;
    if (host) setBoardReady(true);
  }, [host]);
  const openWindow = useCallback<OpenWindow>((record, placement) => activeBoard.current?.open(record, placement), []);

  const leaveWorkspace = useCallback(() => {
    activeBoard.current?.capture();
    activeBoard.current = undefined;
  }, []);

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
    const workspaces = await host.workspaces();
    if (sequence === workspaceRefresh.current) store.syncWorkspaceList(workspaces);
  }, [host, store]);

  function switchDesktop(action: () => Promise<DesktopView | null>) {
    runAction(async () => {
      activeBoard.current?.capture();
      await store.switchDesktop(action, () => { activeBoard.current = undefined; });
      await refreshWorkspaces();
    });
  }

  const closeLastTab = useCallback((id: string, restore: () => void) => {
    if (activeAction.current || store.getShell().activeId !== id) {
      restore();
      return;
    }
    if (!host) {
      activeBoard.current = undefined;
      store.deletePreviewWorkspace(id);
      return;
    }
    runAction(async () => {
      const replacement = await store.switchDesktop(() => {
        const revision = store.getRevision(id);
        if (revision === undefined) throw new Error("The active workspace changed.");
        return host.deleteWorkspace(id, revision);
      }, () => { activeBoard.current = undefined; }).catch((error: unknown) => {
        restore();
        throw error;
      });
      if (replacement === false) restore();
      else if (replacement) await refreshWorkspaces();
    });
  }, [host, refreshWorkspaces, runAction, store]);

  const movePane = useCallback<MovePane>(async (request) => {
    if (!host) throw new Error("Moving panes to new windows requires the desktop app.");
    const result = await host.detachPane(request);
    if (typeof result === "number") return result;
    activeBoard.current = undefined;
    store.applyDesktopView(result);
    return result.revision;
  }, [host, store]);

  function selectWorkspace(id: string) {
    if (id === activeId) return;
    if (host) {
      switchDesktop(() => host.openWorkspace(id));
    } else {
      leaveWorkspace();
      store.updateShell((shell) => ({ ...shell, activeId: id }));
    }
  }

  useEffect(() => {
    if (!host || !boardReady) return;
    let disposed = false;
    let closing = false;
    const cleanups: (() => void)[] = [];

    function report(error: unknown) {
      if (!disposed) setActionError(error instanceof Error ? error.message : String(error));
    }

    async function saveForExit() {
      await activeAction.current;
      activeBoard.current?.capture();
      return store.flush();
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
        }).catch(report).finally(() => { closing = false; });
      }),
      host.listen("desktop-quit-requested", (requestId) => {
        void saveForExit().then((saved) => host.quitReady(requestId, saved)).catch(report);
      }),
      host.listen("desktop-quit-cancelled", report),
    ];
    void Promise.all(subscriptions.map((subscription) => subscription.then((unlisten) => {
      if (disposed) unlisten();
      else cleanups.push(unlisten);
    }))).then(() => {
      if (disposed) return;
      const id = store.getShell().activeId;
      activeBoard.current?.capture();
      return host.ready(store.getBoard(id)).then(refreshWorkspaces);
    }).catch(report);
    return () => {
      disposed = true;
      workspaceRefresh.current++;
      for (const unlisten of cleanups) unlisten();
    };
  }, [boardReady, host, refreshWorkspaces, store]);

  useEffect(() => {
    if (!host) return;
    function desktopShortcuts(event: KeyboardEvent) {
      if (!host || event.defaultPrevented || event.repeat || event.altKey ||
        (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey && key === "n") {
        event.preventDefault();
        runAction(host.newWindow);
      } else if (!event.shiftKey && key === "q") {
        event.preventDefault();
        void host.quit().catch((error: unknown) => setActionError(String(error)));
      }
    }
    window.addEventListener("keydown", desktopShortcuts);
    return () => window.removeEventListener("keydown", desktopShortcuts);
  }, [host, runAction]);

  function saveName(name: string) {
    if (host) {
      if (editor?.mode === "rename") {
        const { id } = editor.workspace;
        runAction(async () => {
          await host.renameWorkspace(id, name);
          await refreshWorkspaces();
        });
      } else {
        switchDesktop(() => host.createWorkspace(name));
      }
      setEditor(undefined);
      return;
    }
    if (editor?.mode === "rename") {
      store.updateShell((shell) => ({
        ...shell,
        workspaces: shell.workspaces.map((workspace) => workspace.id === editor.workspace.id ? { ...workspace, name } : workspace),
      }));
    } else {
      const workspace: Workspace = { id: createLayoutId(), name };
      leaveWorkspace();
      store.updateShell((shell) => ({ ...shell, workspaces: [...shell.workspaces, workspace], activeId: workspace.id }));
    }
    setEditor(undefined);
  }

  const toggleLabel = sidebarVisible ? "Hide sidebar" : "Show sidebar";
  return (
    <OpenWindowContext value={openWindow}>
      <div className="app" data-sidebar={sidebarVisible ? "visible" : "hidden"} data-native-chrome={nativeChrome} inert={moving}>
        <header className="app-chrome" data-tauri-drag-region="">
          <h1 title={appTitle} data-tauri-drag-region="">{appTitle}</h1>
          <IconButton
            className="sidebar-toggle"
            aria-label={toggleLabel}
            aria-controls="workspace-sidebar"
            aria-expanded={sidebarVisible}
            title={`${toggleLabel} (${isMac ? "⌘" : "Ctrl+"}B)`}
            onClick={changeSidebar}
          >
            {sidebarVisible ? <PanelLeftClose size={14} /> : <PanelLeft size={14} />}
          </IconButton>
          {headerActions}
        </header>
        <aside id="workspace-sidebar" className="sidebar" aria-label="Workspace sidebar" hidden={!sidebarVisible}>
          <nav aria-label="Workspaces" className="workspace-list">
            {workspaces.map((workspace) => {
              const selected = workspace.id === activeId;
              const open = selected || workspace.open === true;
              const Icon = open ? FolderOpen : Folder;
              return (
                <div className="workspace-row" key={workspace.id} data-selected={selected}>
                  <button
                    type="button"
                    className="workspace-link"
                    aria-current={selected ? "page" : undefined}
                    aria-description={open && !selected ? "Open in another window" : undefined}
                    onClick={() => selectWorkspace(workspace.id)}
                  >
                    <Icon size={13} aria-hidden="true" />
                    <span title={workspace.name}>{workspace.name}</span>
                  </button>
                  <IconButton
                    className="workspace-rename"
                    aria-label={`Rename workspace ${workspace.name}`}
                    title="Rename workspace"
                    onClick={() => setEditor({ mode: "rename", workspace })}
                  >
                    <Pencil size={11} />
                  </IconButton>
                </div>
              );
            })}
            <button type="button" className="workspace-add" onClick={() => setEditor({ mode: "create" })}>
              <Plus size={14} /><span>New workspace</span>
            </button>
            {host && (
              <button type="button" className="workspace-add" onClick={() => runAction(host.newWindow)}>
                <AppWindow size={14} /><span>New window</span>
              </button>
            )}
          </nav>
        </aside>
        {active ? (
          <WorkspaceBoard
            key={active.id}
            workspaceId={active.id}
            store={store}
            windows={windows}
            onReady={onBoardReady}
            onCloseLastTab={closeLastTab}
            moving={moving}
            detachPane={host ? movePane : undefined}
            runAction={runAction}
          />
        ) : (
          <main className="workspace-board" aria-label="Workspace layout">
            <div className="empty-workspace">
              <h2>Create a workspace</h2>
              <Button onClick={() => setEditor({ mode: "create" })}>New workspace</Button>
            </div>
          </main>
        )}
        {(actionError ?? saveError) && <p className="workspace-save-error" role="alert">{actionError ?? saveError}</p>}
        {editor && (
          <WorkspaceNameDialog
            mode={editor.mode}
            originalName={editor.mode === "rename" ? editor.workspace.name : ""}
            onSave={saveName}
            onDismiss={() => setEditor(undefined)}
          />
        )}
      </div>
    </OpenWindowContext>
  );
}

function WorkspaceNameDialog({
  mode, originalName, onSave, onDismiss,
}: {
  mode: "create" | "rename";
  originalName: string;
  onSave(name: string): void;
  onDismiss(): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(originalName);
  useEffect(() => {
    input.current?.select();
  }, []);

  return (
    <Dialog labelledBy="workspace-form-title" onDismiss={onDismiss}>
      <form className="workspace-name-form" onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) onSave(name.trim());
      }}>
        <div className="dialog-heading">
          <h2 id="workspace-form-title">{mode === "create" ? "New workspace" : "Rename workspace"}</h2>
          <IconButton aria-label="Close dialog" onClick={onDismiss}>
            <X size={16} />
          </IconButton>
        </div>
        <label htmlFor="workspace-name">Workspace name</label>
        <input
          className="text-field"
          id="workspace-name"
          ref={input}
          autoFocus
          value={name}
          maxLength={60}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="dialog-actions">
          <Button onClick={onDismiss}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!name.trim()}>
            {mode === "create" ? "Create workspace" : "Save name"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
