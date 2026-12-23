import { createContext, type MouseEvent } from "react";

export type TouchPolicy = {
  activeEditor(): HTMLElement | undefined;
  onHold?(): void;
};
export const TouchControls = createContext<TouchPolicy | undefined>(undefined);

// WebKit synthesizes a mouse press after a tap. Cancel only its focus
// change, leaving scrolling, text fields and native click activation intact.
export function preserveEditorFocus(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
}
