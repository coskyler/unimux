import type { DockviewApi, IDockviewPanel } from "dockview-react";

export type FocusHistory = { paneId: string; tabs: string[] }[];

export function isFocusHistory(value: unknown): value is FocusHistory {
  return Array.isArray(value) && value.every(pane =>
    pane && typeof pane.paneId === "string" && Array.isArray(pane.tabs) && pane.tabs.every((id: unknown) => typeof id === "string"));
}

export function withVisit(history: FocusHistory, panel: IDockviewPanel): FocusHistory {
  const paneId = panel.group.id;
  if (history[0]?.paneId === paneId && history[0].tabs[0] === panel.id) return history;
  const previous = history.find(pane => pane.paneId === paneId)?.tabs ?? [];
  return [{ paneId, tabs: [panel.id, ...previous.filter(id => id !== panel.id)] }, ...history.filter(pane => pane.paneId !== paneId)];
}

export function liveHistory(history: FocusHistory, api: DockviewApi): FocusHistory {
  return history.flatMap(({ paneId, tabs }) => {
    const group = api.getGroup(paneId);
    if (!group) return [];
    const members = new Set(group.panels.map(panel => panel.id));
    return [{ paneId, tabs: tabs.filter(id => members.has(id)) }];
  });
}

export function closeSuccessor(history: FocusHistory, api: DockviewApi, closing: IDockviewPanel) {
  if (closing !== api.activePanel) return api.activePanel;
  if (closing.group.size > 1) {
    for (const id of history.find(pane => pane.paneId === closing.group.id)?.tabs ?? []) {
      const panel = api.getPanel(id);
      if (panel && panel !== closing && panel.group === closing.group) return panel;
    }
  } else {
    for (const { paneId } of history) {
      const group = api.getGroup(paneId);
      if (group && group !== closing.group && group.activePanel) return group.activePanel;
    }
  }
}
