import { createRoot } from "react-dom/client";
import { useRef } from "react";
import "dockview-react/dist/styles/dockview.css";
import { App } from "../../src/App";
import { Button } from "../../src/design/Button";
import "../../src/design/tokens.css";
import "../../src/design/controls.css";
import "../../src/styles.css";
import "../../src/design/popup.css";
import "../../src/dockview.css";
import { appWindows } from "../../src/windows/appWindows";
import { useOpenWindow } from "../../src/windows/openWindow";
import { placeholder } from "../../src/windows/Placeholder";
import { createWindowRegistry, defineWindow, isObject } from "../../src/windows/registry";

type DraftState = { readonly title: string; readonly text: string; readonly edits: number };

const draft = defineWindow<DraftState>({
  kind: "draft-fixture",
  title: "Draft",
  version: 1,
  readState(value) {
    if (isObject(value) && typeof value.title === "string" && typeof value.text === "string" &&
      typeof value.edits === "number" && value.edits >= 0) {
      return { title: value.title, text: value.text, edits: value.edits };
    }
  },
  getTitle: ({ title }) => title,
  Component({ windowId, savedState, setSavedState, isActive, isVisible }) {
    if (savedState.text === "throw on render") throw new Error("Draft could not render");
    return (
      <section className="pane-content" data-window-id={windowId} data-active={isActive} data-visible={isVisible}>
        <input aria-label={`${savedState.title} text`} value={savedState.text} onChange={(event) => {
          const text = event.currentTarget.value;
          setSavedState((previous) => ({ ...previous, text }));
          setSavedState((previous) => ({ ...previous, edits: previous.edits + 1 }));
        }} />
        <output>{savedState.edits}</output>
        <button type="button" onClick={() => setSavedState((previous) => ({ ...previous, title: `${previous.title} renamed` }))}>
          Rename {savedState.title}
        </button>
        <button type="button" onClick={() => setSavedState((previous) => ({ ...previous, edits: -1 }))}>Try invalid state</button>
        <button type="button" onClick={() => {
          setSavedState((previous) => ({ ...previous, text: "é".repeat(33 * 1024) }));
          setSavedState((previous) => ({ ...previous, edits: previous.edits + 1 }));
        }}>Try oversized state</button>
      </section>
    );
  },
});

function DraftActions() {
  const openWindow = useOpenWindow();
  const count = useRef(0);

  function openDraft(direction: "within" | "right") {
    openWindow(draft.create({ title: `Draft ${++count.current}`, text: "", edits: 0 }), { direction });
  }

  return <>
    <Button onClick={() => openDraft("within")}>Open draft</Button>
    <Button onClick={() => openDraft("right")}>Open draft in split</Button>
  </>;
}

createRoot(document.getElementById("root")!).render(
  <App windows={{ ...appWindows, registry: createWindowRegistry(placeholder, draft) }} headerActions={<DraftActions />} />,
);
