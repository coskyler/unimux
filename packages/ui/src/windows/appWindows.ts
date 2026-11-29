import type { WindowConfiguration } from "./configuration";
import { placeholder } from "./Placeholder";
import { createWindowRegistry } from "./registry";

function sample(title: string, detail = "Placeholder tab.") {
  return placeholder.create({ title, detail });
}

export const appWindows: WindowConfiguration = {
  registry: createWindowRegistry(placeholder),
  newWindow(titles) {
    let index = titles.length + 1;
    const usedTitles = new Set(titles);
    while (usedTitles.has(`Tab ${index}`)) index++;
    return sample(`Tab ${index}`);
  },
  initialWindows(workspaceId) {
    if (workspaceId !== "unimux") return [{ record: sample("New tab") }];
    return [
      { record: sample("Layout", "Drag a tab to an edge to split, or into a tab bar to stack."), active: true },
      { record: sample("Notes", "A place for quick notes."), relativeTo: 0 },
      { record: sample("Scratchpad", "A spare pane for quick work."), relativeTo: 0, direction: "right" },
      { record: sample("Preview", "A separate pane for a future session."), relativeTo: 2, direction: "below" },
    ];
  },
};
