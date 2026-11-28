import { Folder, PanelLeft, PanelLeftClose, Pencil, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DockviewApi, SerializedDockview } from "dockview-react";
import { Button, IconButton } from "./design/Button";
import { Dialog } from "./design/Dialog";
import { WorkspaceBoard } from "./WorkspaceBoard";
import { createLayoutId, readCatalog, writeCatalog } from "./workspaces";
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

export function App() {
  const [initial] = useState(readCatalog);
  const [workspaces, setWorkspaces] = useState(initial.workspaces);
  const [activeId, setActiveId] = useState(initial.activeId);
  const [sidebarVisible, setSidebarVisible] = useState(initial.sidebarVisible);
  const [editor, setEditor] = useState<WorkspaceEditor>();
  const layouts = useRef({ ...initial.layouts });
  const activeBoard = useRef<{ id: string; api: DockviewApi } | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = workspaces.find(({ id }) => id === activeId)!;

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
    document.title = active.name;
    void nativeWindow?.setTitle(active.name).catch((error: unknown) => {
      console.warn("Could not update the window title", error);
    });
  }, [active.name]);

  const persist = useCallback(() => {
    writeCatalog({ workspaces, activeId, sidebarVisible, layouts: layouts.current });
  }, [workspaces, activeId, sidebarVisible]);

  useEffect(() => {
    persist();
    function saveOnExit() {
      const board = activeBoard.current;
      if (board) layouts.current[board.id] = board.api.toJSON();
      persist();
    }
    window.addEventListener("pagehide", saveOnExit);
    return () => {
      clearTimeout(saveTimer.current);
      window.removeEventListener("pagehide", saveOnExit);
    };
  }, [persist]);

  useEffect(() => {
    function toggleSidebar(event: KeyboardEvent) {
      if (event.code !== "KeyB" || event.repeat || event.defaultPrevented ||
        event.altKey || event.shiftKey || (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) ||
        document.querySelector("dialog[open]")) return;
      event.preventDefault();
      setSidebarVisible((visible) => !visible);
    }
    window.addEventListener("keydown", toggleSidebar);
    return () => window.removeEventListener("keydown", toggleSidebar);
  }, []);

  const onLayoutChange = useCallback((id: string, layout: SerializedDockview) => {
    layouts.current[id] = layout;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(persist, 180);
  }, [persist]);

  const onBoardReady = useCallback((id: string, api: DockviewApi) => {
    activeBoard.current = { id, api };
  }, []);

  function selectWorkspace(id: string) {
    if (id === activeId) return;
    const board = activeBoard.current;
    if (board) layouts.current[board.id] = board.api.toJSON();
    activeBoard.current = undefined;
    setActiveId(id);
  }

  function saveName(name: string) {
    if (editor?.mode === "rename") {
      setWorkspaces((current) => current.map((workspace) => workspace.id === editor.workspace.id ? { ...workspace, name } : workspace));
    } else {
      const workspace: Workspace = { id: createLayoutId(), name };
      setWorkspaces((current) => [...current, workspace]);
      selectWorkspace(workspace.id);
    }
    setEditor(undefined);
  }

  const toggleLabel = sidebarVisible ? "Hide sidebar" : "Show sidebar";
  return (
    <div className="app" data-sidebar={sidebarVisible ? "visible" : "hidden"} data-native-chrome={nativeChrome}>
      <header className="app-chrome" data-tauri-drag-region="">
        <h1 title={active.name} data-tauri-drag-region="">{active.name}</h1>
        <IconButton
          className="sidebar-toggle"
          aria-label={toggleLabel}
          aria-controls="workspace-sidebar"
          aria-expanded={sidebarVisible}
          title={`${toggleLabel} (${isMac ? "⌘" : "Ctrl+"}B)`}
          onClick={() => setSidebarVisible((visible) => !visible)}
        >
          {sidebarVisible ? <PanelLeftClose size={14} /> : <PanelLeft size={14} />}
        </IconButton>
      </header>
      <aside id="workspace-sidebar" className="sidebar" aria-label="Workspace sidebar" hidden={!sidebarVisible}>
        <nav aria-label="Workspaces" className="workspace-list">
          {workspaces.map((workspace) => (
            <div className="workspace-row" key={workspace.id} data-selected={workspace.id === activeId}>
              <button
                type="button"
                className="workspace-link"
                aria-current={workspace.id === activeId ? "page" : undefined}
                onClick={() => selectWorkspace(workspace.id)}
              >
                <Folder size={13} className="workspace-icon" />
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
          ))}
          <button type="button" className="workspace-add" onClick={() => setEditor({ mode: "create" })}>
            <Plus size={14} /><span>New workspace</span>
          </button>
        </nav>
      </aside>
      <WorkspaceBoard
        key={active.id}
        workspace={active}
        initialLayout={layouts.current[active.id]}
        onLayoutChange={onLayoutChange}
        onReady={onBoardReady}
      />
      {editor && (
        <WorkspaceNameDialog
          mode={editor.mode}
          originalName={editor.mode === "rename" ? editor.workspace.name : ""}
          onSave={saveName}
          onDismiss={() => setEditor(undefined)}
        />
      )}
    </div>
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
