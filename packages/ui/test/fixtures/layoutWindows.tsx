import { Orientation } from "dockview-react";
import type { WorkspaceBoardState } from "../../src/workspaces";
import type { WindowConfiguration } from "../../src/windows/configuration";
import { createWindowRegistry, defineWindow, isObject } from "../../src/windows/registry";

type FixtureState = { title: string; detail: string };

export const fixturePane = defineWindow<FixtureState>({
  kind: "fixture-pane",
  version: 1,
  title: "New tab",
  Component({ savedState }) {
    return <p className="pane-content scroll-y scroll-isolated" data-content={savedState.title}>{savedState.detail}</p>;
  },
  readState(value) {
    if (isObject(value) && typeof value.title === "string" && typeof value.detail === "string") {
      return { title: value.title, detail: value.detail };
    }
  },
  getTitle: ({ title }) => title,
});

function sample(title: string) {
  return fixturePane.create({ title, detail: "Fixture tab." });
}

let tabNumber = 0;
export const layoutWindows: WindowConfiguration = {
  registry: createWindowRegistry(fixturePane),
  newWindow: () => sample(`Tab ${++tabNumber}`),
};

const titles = ["Layout", "Notes", "Scratchpad", "Preview"];
function pane(id: string, size: number, ...views: string[]) {
  return { type: "leaf" as const, data: { id, views, activeView: views[0]! }, size };
}
export const fixtureBoard: WorkspaceBoardState = {
  windows: Object.fromEntries(titles.map(title => [title, sample(title)])),
  layout: {
    grid: { width: 1000, height: 700, orientation: Orientation.HORIZONTAL, root: { type: "branch", size: 700, data: [
      pane("1", 500, "Layout", "Notes"),
      { type: "branch", size: 500, data: [pane("2", 350, "Scratchpad"), pane("3", 350, "Preview")] },
    ] } },
    panels: Object.fromEntries(titles.map(id => [id, { id, title: id, contentComponent: "window", tabComponent: "props.defaultTabComponent", minimumWidth: 150, minimumHeight: 88 }])),
    activeGroup: "1",
  },
};

export function seedPreview() {
  const key = "unimux.workspaces.v3";
  if (localStorage.getItem(key) !== null) return;
  const workspaces = ["unimux", "Experiments", "Scratch"].map(name => ({ id: name.toLowerCase(), name }));
  localStorage.setItem(key, JSON.stringify({
    shell: { activeId: "unimux", sidebarVisible: true, workspaces }, boards: { unimux: fixtureBoard },
  }));
}
