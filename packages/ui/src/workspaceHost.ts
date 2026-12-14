import { getDesktopShell } from "./desktopShell";
import type { SerializedDockview, SerializedDockviewGroup } from "dockview-react";
import type { NoticeRecord, NoticeTransport } from "./windows/attentionLedger";
import type { Workspace, WorkspaceBoardState, WorkspaceShell } from "./workspaces";

export interface DesktopView {
  shell: WorkspaceShell;
  board: WorkspaceBoardState;
  revision: number;
  stagedGroup: SerializedDockviewGroup | null;
  staged: boolean;
  notices?: NoticeRecord[];
}

interface SavePatch {
  sidebarVisible: boolean;
  sidebarWidth?: number;
  workspace?: {
    id: string;
    revision: number;
    board: WorkspaceBoardState;
  };
}

interface DetachRequest {
  workspaceId: string;
  revision: number;
  remainingLayout?: SerializedDockview;
  group: SerializedDockviewGroup;
}

export type MovePane = (request: DetachRequest) => Promise<number>;

export function getDesktopHost() {
  const shell = getDesktopShell();
  if (!shell) return;
  const { invoke, listen, label, quit } = shell;
  return {
    label, listen, quit,
    layoutCatalog: (includeClosed: boolean) => invoke<{ open: string[]; closed: {id: string; name: string; layout: SerializedDockview | null}[] }>("desktop_layout_catalog", { includeClosed }),
    attention: {
      snapshot: () => invoke<NoticeRecord[]>("desktop_attention_snapshot"),
      listen: receive => listen("desktop-attention-changed", receive),
      write: (id, revision, state, owner) => invoke("desktop_attention_write", { id, revision, value: state, owner }),
    } satisfies NoticeTransport,
    bootstrap: () => invoke<DesktopView>("desktop_bootstrap"),
    startupFailed: () => invoke<void>("desktop_startup_failed"),
    workspaces: () => invoke<Workspace[]>("desktop_workspaces"),
    save: (patch: SavePatch) => invoke<number>("desktop_save", { patch }),
    openWorkspace: (id: string) => invoke<DesktopView | null>("desktop_open_workspace", { id }),
    createWorkspace: () => invoke<DesktopView>("desktop_create_workspace"),
    renameWorkspace: (id: string, name: string) => invoke<void>("desktop_rename_workspace", { id, name }),
    reorderWorkspace: (id: string, beforeId: string | null) => invoke<void>("desktop_reorder_workspace", { id, beforeId }),
    deleteWorkspace: (id: string, revision: number) => invoke<DesktopView>("desktop_delete_workspace", { id, revision }),
    ready: (board: WorkspaceBoardState) => invoke<void>("desktop_ready", { board }),
    newWindow: () => invoke<void>("desktop_new_window"),
    detachPane: (request: DetachRequest) => invoke<number | DesktopView>("desktop_detach_pane", { request }),
    closeWindow: () => invoke<void>("desktop_close_window"),
    quitReady: (requestId: number, saved: boolean) => invoke<void>("desktop_quit_ready", { requestId, saved }),
  };
}

export type DesktopHost = NonNullable<ReturnType<typeof getDesktopHost>>;
export interface DesktopWorkspace {
  host: DesktopHost;
  view: DesktopView;
}
