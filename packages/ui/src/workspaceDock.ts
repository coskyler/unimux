import type { DockviewApi, IDockviewPanel, SerializedDockview } from "dockview-react";
import type { WindowConfiguration, WindowPlacement } from "./windows/configuration";
import type { WindowRecord } from "./windows/registry";
import type { MovePane } from "./workspaceHost";
import { createLayoutId, type WorkspaceStore } from "./workspaces";

export const WINDOW_HOST_COMPONENT = "window";

export function createWorkspaceDock(api: DockviewApi, workspaceId: string, store: WorkspaceStore, windows: WindowConfiguration) {
  let transferring = false;
  let deleting = false;
  let rollingBackAdd = false;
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
      rollingBackAdd = true;
      try {
        api.getPanel(id)?.api.close();
      } finally {
        rollingBackAdd = false;
      }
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
    if (!transferring && !deleting && store.getShell().activeId === workspaceId) store.setLayout(workspaceId, api.toJSON());
  }

  function open(record: WindowRecord, { groupId = api.activeGroup?.id, direction }: WindowPlacement = {}) {
    const panel = add(record, { groupId, direction });
    capture();
    return panel.id;
  }

  return {
    api,
    capture,
    open,
    watchLastTab(onClose: (id: string, restore: () => void) => void) {
      let beforeClose: SerializedDockview | undefined;
      let disposed = false;
      const before = api.onWillMutateLayout(({ kind }) => {
        if (kind === "remove" && api.panels.length === 1 && !transferring && !deleting && !rollingBackAdd &&
          !store.isStaged() && store.getShell().activeId === workspaceId) beforeClose = api.toJSON();
      });
      const after = api.onDidMutateLayout(() => {
        const previous = beforeClose;
        beforeClose = undefined;
        if (!previous || api.panels.length) return;
        deleting = true;
        queueMicrotask(() => {
          if (disposed) return;
          onClose(workspaceId, () => {
            if (disposed) return;
            api.fromJSON(previous);
            deleting = false;
            capture();
          });
        });
      });
      return () => { disposed = true; before.dispose(); after.dispose(); };
    },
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
        removed = true;
        api.removeGroup(group);
        const nextRevision = await move({ workspaceId, revision, group: pane, remainingLayout: api.toJSON() });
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
      if (!panel) return;
      panel.api.close();
      capture();
    },
  };
}

export type WorkspaceCommands = Pick<ReturnType<typeof createWorkspaceDock>, "open" | "capture">;
