import type { WindowConfiguration } from "../../src/windows/configuration";
import { createWindowRegistry, defineWindow, isObject } from "../../src/windows/registry";

type FixtureState = { title: string; detail: string };

export const fixturePane = defineWindow<FixtureState>({
  kind: "fixture-pane",
  version: 1,
  title: "New tab",
  Component({ savedState }) {
    return <p className="pane-content" data-content={savedState.title}>{savedState.detail}</p>;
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

export const layoutWindows: WindowConfiguration = {
  registry: createWindowRegistry(fixturePane),
  newWindow(titles) {
    let index = titles.length + 1;
    const usedTitles = new Set(titles);
    while (usedTitles.has(`Tab ${index}`)) index++;
    return sample(`Tab ${index}`);
  },
  initialWindows(workspaceId) {
    if (workspaceId !== "unimux") return [{ record: sample("New tab") }];
    return [
      { record: sample("Layout"), active: true },
      { record: sample("Notes"), relativeTo: 0 },
      { record: sample("Scratchpad"), relativeTo: 0, direction: "right" },
      { record: sample("Preview"), relativeTo: 2, direction: "below" },
    ];
  },
};
