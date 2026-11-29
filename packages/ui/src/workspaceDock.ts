import type { DockviewApi, IDockviewPanel } from "dockview-react";
import type { WindowConfiguration, WindowPlacement } from "./windows/configuration";
import type { WindowRecord } from "./windows/registry";
import type { MovePane } from "./workspaceHost";
import { createLayoutId, type WorkspaceStore } from "./workspaces";

export const WINDOW_HOST_COMPONENT = "window";

export function createWorkspaceDock(
  api: DockviewApi, workspaceId: string, store: WorkspaceStore, windows: WindowConfiguration, onCloseLastTab: (id: string) => void,
) {
  let transferring = false;
  function mount(id: string, title: string, { groupId, direction = "within" }: WindowPlacement) {
    return api.addPanel({
      id,
      component: WINDOW_HOST_COMPONENT,
      title,
      minimumWidth: 150,
      minimumHeight: 88,
      position: groupId ? { referenceGroup: groupId, direction } : undefined,
    });
  }

  function add(record: WindowRecord, placement: WindowPlacement = {}) {
    const window = windows.registry.resolve(record);
    if (!window) throw new Error(`Invalid window record for ${record.kind}`);
    const id = createLayoutId();
    store.setWindow(workspaceId, id, record);
    try {
      return mount(id, window.title, placement);
    } catch (error) {
      api.getPanel(id)?.api.close();
      store.setWindow(workspaceId, id, undefined);
      throw error;
    }
  }

  const { layout, windows: records } = store.getBoard(workspaceId);
  const stagedGroup = store.getStagedGroup();
  if (stagedGroup) {
    api.addGroupFromJSON(stagedGroup);
  } else if (layout && Object.keys(layout.panels ?? {}).length) {
    try {
      if (Object.values(layout.panels).some((panel) => panel.contentComponent !== WINDOW_HOST_COMPONENT)) {
        throw new Error("Invalid window host in workspace layout");
      }
      api.fromJSON(layout);
    } catch {
      api.clear();
      restoreStack();
    }
  } else if (Object.keys(records).length) {
    restoreStack();
  }
  if (!api.panels.length) {
    const panels: IDockviewPanel[] = [];
    let active: IDockviewPanel | undefined;
    for (const { record, relativeTo, direction, active: selected } of windows.initialWindows(workspaceId)) {
      const groupId = relativeTo === undefined ? undefined : panels[relativeTo]?.group.id;
      const panel = add(record, { groupId, direction });
      if (selected) active = panel;
      panels.push(panel);
    }
    active?.api.setActive();
  }

  function restoreStack() {
    for (const [id, record] of Object.entries(records)) {
      const title = windows.registry.resolve(record)?.title ?? "Unavailable tab";
      mount(id, title, { groupId: api.activeGroup?.id });
    }
  }

  function capture() {
    if (!transferring && store.getShell().activeId === workspaceId) store.setLayout(workspaceId, api.toJSON());
  }

  function open(record: WindowRecord, { groupId = api.activeGroup?.id, direction }: WindowPlacement = {}) {
    const panel = add(record, { groupId, direction });
    capture();
    return panel.id;
  }

  function requestLastTabClose() {
    if (api.panels.length !== 1) return false;
    if (!transferring && !store.isStaged() && store.getShell().activeId === workspaceId) {
      onCloseLastTab(workspaceId);
    }
    return true;
  }

  return {
    api,
    capture,
    open,
    requestLastTabClose,
    openDefault(placement?: WindowPlacement) {
      open(windows.newWindow(api.panels.map((panel) => panel.title)), placement);
    },
    async detach(groupId: string, move: MovePane) {
      const group = api.getGroup(groupId);
      if (!group || transferring) throw new Error("The pane is unavailable.");
      const pane = api.serializeGroup(group);
      const before = api.toJSON();
      capture();
      transferring = true;
      let removed = false;
      try {
        if (!await store.flush()) throw new Error("Save the workspace before moving the pane.");
        const revision = store.getRevision(workspaceId);
        if (revision === undefined) throw new Error("The workspace has no saved desktop state.");
        if (pane.group.views.length < api.panels.length) {
          removed = true;
          api.removeGroup(group);
        }
        const nextRevision = await move({ workspaceId, revision, group: pane, remainingLayout: removed ? api.toJSON() : undefined });
        store.adoptRevision(workspaceId, nextRevision);
      } catch (error) {
        if (removed) api.fromJSON(before);
        throw error;
      } finally {
        transferring = false;
        capture();
      }
    },
    close(windowId: string) {
      const panel = api.getPanel(windowId);
      if (!panel || requestLastTabClose()) return;
      panel.api.close();
      capture();
    },
  };
}

export type WorkspaceCommands = Pick<ReturnType<typeof createWorkspaceDock>, "open" | "capture">;
