import { defineWindow, isObject, type WindowProps } from "./registry";

type PlaceholderState = { readonly title: string; readonly detail: string };

function Placeholder({ savedState }: WindowProps<PlaceholderState>) {
  return <p className="pane-content" data-content={savedState.title}>{savedState.detail}</p>;
}

export const placeholder = defineWindow<PlaceholderState>({
  kind: "placeholder",
  version: 1,
  title: "New tab",
  Component: Placeholder,
  readState(value) {
    if (isObject(value) && typeof value.title === "string" && typeof value.detail === "string") {
      return { title: value.title, detail: value.detail };
    }
  },
  getTitle: ({ title }) => title,
});
