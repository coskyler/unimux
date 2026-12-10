import type { ShortcutCommand } from "./shortcuts/commands";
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

interface DesktopEvents {
  "desktop-shortcut": ShortcutCommand;
  "desktop-catalog-changed": null;
  "desktop-close-requested": null;
  "desktop-quit-requested": number;
  "desktop-quit-cancelled": string;
  "desktop-activated": null;
}

interface TauriBridge {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(name: string, handler: (event: { payload: T }) => void, options: { target: string }): Promise<() => void> };
  window: { getCurrentWindow(): { label: string } };
}

export function getDesktopHost() {
  const bridge = (window as Window & { __TAURI__?: TauriBridge }).__TAURI__;
  if (!bridge?.core || !bridge.event) return;
  const { invoke } = bridge.core;
  const target = bridge.window.getCurrentWindow().label;
  return {
    label: target,
    layoutCatalog: (includeClosed: boolean) => invoke<{ open: string[]; closed: {id: string; name: string; layout: SerializedDockview | null}[] }>("desktop_layout_catalog", { includeClosed }),
    attention: {
      snapshot: () => invoke<NoticeRecord[]>("desktop_attention_snapshot"),
      listen: receive => bridge.event.listen<NoticeRecord>("desktop-attention-changed", event => receive(event.payload), { target }),
      write: (id, revision, state, owner) => invoke("desktop_attention_write", { id, revision, value: state, owner }),
    } satisfies NoticeTransport,
    bootstrap: () => invoke<DesktopView>("desktop_bootstrap"),
    startupFailed: () => invoke<void>("desktop_startup_failed"),
    workspaces: () => invoke<Workspace[]>("desktop_workspaces"),
    save: (patch: SavePatch) => invoke<number>("desktop_save", { patch }),
    openWorkspace: (id: string) => invoke<DesktopView | null>("desktop_open_workspace", { id }),
    createWorkspace: () => invoke<DesktopView>("desktop_create_workspace"),
    renameWorkspace: (id: string, name: string) => invoke<void>("desktop_rename_workspace", { id, name }),
    deleteWorkspace: (id: string, revision: number) => invoke<DesktopView>("desktop_delete_workspace", { id, revision }),
    ready: (board: WorkspaceBoardState) => invoke<void>("desktop_ready", { board }),
    newWindow: () => invoke<void>("desktop_new_window"),
    detachPane: (request: DetachRequest) => invoke<number | DesktopView>("desktop_detach_pane", { request }),
    closeWindow: () => invoke<void>("desktop_close_window"),
    quit: () => invoke<void>("desktop_quit"),
    quitReady: (requestId: number, saved: boolean) => invoke<void>("desktop_quit_ready", { requestId, saved }),
    listen<K extends keyof DesktopEvents>(event: K, handler: (payload: DesktopEvents[K]) => void) {
      return bridge.event.listen<DesktopEvents[K]>(event, ({ payload }) => handler(payload), { target });
    },
  };
}

export type DesktopHost = NonNullable<ReturnType<typeof getDesktopHost>>;
export interface DesktopWorkspace {
  host: DesktopHost;
  view: DesktopView;
}
