import type { DockviewApi, IDockviewPanel, SerializedDockview } from "dockview-react";
import type { WindowConfiguration, WindowPlacement } from "./windows/configuration";
import type { WindowRecord } from "./windows/registry";
import { closeSuccessor, liveHistory, withVisit } from "./workspace/focusHistory";
import type { MovePane } from "./workspaceHost";
import { createLayoutId, type WorkspaceStore } from "./workspaces";

export const WINDOW_HOST_COMPONENT = "window";

function focusPanelTab(panel: IDockviewPanel) {
  panel.view.tab.element.closest<HTMLElement>('[role="tab"]')?.focus({ preventScroll: true });
}

export function createWorkspaceDock(
  api: DockviewApi, workspaceId: string, store: WorkspaceStore, windows: WindowConfiguration, onCloseLastTab: (id: string) => void,
) {
  let transferring = false;
  let closing = false;
  function mount(id: string, view: ReturnType<typeof windows.registry.resolve>, { groupId, inactive, direction = "within" }: WindowPlacement) {
    return api.addPanel({
      id,
      inactive,
      component: WINDOW_HOST_COMPONENT,
      title: view?.title ?? "Unavailable tab",
      renderer: view?.keepMounted ? "always" : "onlyWhenVisible",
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
      return mount(id, window, placement);
    } catch (error) {
      api.getPanel(id)?.api.close();
      store.setWindow(workspaceId, id, undefined);
      throw error;
    }
  }

  const { layout, windows: records } = store.getBoard(workspaceId);
  const stagedGroup = store.getStagedGroup();
  function withWindowRenderers<T extends Pick<SerializedDockview, "panels">>(layout: T): T {
    const panels = Object.fromEntries(Object.entries(layout.panels).map(([id, panel]) => [id, {
      ...panel, renderer: windows.registry.resolve(records[id])?.keepMounted ? "always" : "onlyWhenVisible",
    }]));
    return { ...layout, panels };
  }
  if (stagedGroup) {
    api.addGroupFromJSON(withWindowRenderers(stagedGroup));
  } else if (layout && Object.keys(layout.panels ?? {}).length) {
    try {
      if (Object.values(layout.panels).some((panel) => panel.contentComponent !== WINDOW_HOST_COMPONENT)) {
        throw new Error("Invalid window host in workspace layout");
      }
      api.fromJSON(withWindowRenderers(layout));
    } catch {
      api.clear();
      restoreStack();
    }
  } else if (Object.keys(records).length) {
    restoreStack();
  }
  if (!api.panels.length) openDefault();

  function restoreStack() {
    for (const [id, record] of Object.entries(records)) {
      mount(id, windows.registry.resolve(record), { groupId: api.activeGroup?.id });
    }
  }

  function history() {
    return store.getBoard(workspaceId).focusHistory ?? [];
  }

  function recordVisit() {
    if (!closing && !transferring && api.activePanel) {
      store.setFocusHistory(workspaceId, withVisit(history(), api.activePanel));
    }
  }

  function capture() {
    if (closing || transferring || store.getShell().activeId !== workspaceId) return;
    store.setLayout(workspaceId, api.toJSON(), liveHistory(history(), api));
  }

  function open(record: WindowRecord, { groupId = api.activeGroup?.id, direction, inactive }: WindowPlacement = {}) {
    const panel = add(record, { groupId, direction, inactive });
    if (!inactive) focusPanelTab(panel);
    capture();
    return panel.id;
  }

  function openDefault(placement?: WindowPlacement) {
    const group = placement?.groupId ? api.getGroup(placement.groupId) : api.activeGroup;
    const tab = group?.activePanel;
    const record = windows.newWindow(tab && store.getWindow(workspaceId, tab.id));
    function show(next: WindowRecord) {
      if (group) open(next, { ...placement, groupId: group.id });
      else add(next);
    }
    if (record instanceof Promise) {
      void record.then(next => {
        if (store.getShell().activeId === workspaceId && (!group || api.getGroup(group.id) === group)) show(next);
      });
    } else show(record);
  }

  function activate(panel?: IDockviewPanel) {
    if (!panel || panel === api.activePanel) return;
    panel.api.setActive();
    focusPanelTab(panel);
  }

  function focusPane(direction: "left" | "right" | "up" | "down") {
    const group = api.activeGroup;
    if (group) activate(api.adjacentGroupInDirection(group, direction)?.activePanel);
  }

  function cycleTab(offset: -1 | 1) {
    const group = api.activeGroup;
    if (!group?.activePanel) return;
    const tabs = group.panels;
    activate(tabs[(tabs.indexOf(group.activePanel) + offset + tabs.length) % tabs.length]);
  }

  function requestLastTabClose() {
    if (api.panels.length !== 1) return false;
    if (!transferring && !store.isStaged() && store.getShell().activeId === workspaceId) {
      onCloseLastTab(workspaceId);
    }
    return true;
  }

  function close(windowId: string) {
    const panel = api.getPanel(windowId);
    if (!panel || requestLastTabClose()) return;
    const active = api.activePanel;
    const target = closeSuccessor(history(), api, panel);
    // Dockview can briefly activate a background pane while replacing its selected tab.
    closing = true;
    try {
      if (target && active === panel) target.api.setActive();
      panel.api.close();
      if (target && target !== api.activePanel) target.api.setActive();
      if (api.activePanel && (active === panel || document.activeElement === document.body)) focusPanelTab(api.activePanel);
    } finally {
      closing = false;
      recordVisit();
    }
    capture();
  }

  return {
    api,
    workspaceId,
    capture,
    open,
    recordVisit,
    focusPane,
    cycleTab,
    openDefault,
    async detach(groupId: string, move: MovePane) {
      const group = api.getGroup(groupId);
      if (!group || transferring) throw new Error("The pane is unavailable.");
      const pane = api.serializeGroup(group);
      const before = api.toJSON();
      capture();
      transferring = true;
      let removed = false;
      try {
        if (!await store.settle()) throw new Error("Save the workspace before moving the pane.");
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
        recordVisit();
        capture();
      }
    },
    close,
    closeFocusedTab() {
      if (api.activePanel) close(api.activePanel.id);
    },
  };
}

export type WorkspaceCommands = Pick<ReturnType<typeof createWorkspaceDock>, "open" | "openDefault" | "focusPane" | "cycleTab" | "closeFocusedTab" | "capture" | "api" | "workspaceId">;
