import { createContext } from "react";

export const WidgetTextInput = createContext<((frame: HTMLIFrameElement, text: string) => void) | undefined>(undefined);

export function focusDraftEnd(field: HTMLTextAreaElement) {
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
}

export function insertDraftText(field: HTMLTextAreaElement, text: string) {
  focusDraftEnd(field);
  // A native edit updates React and preserves the textarea's undo history.
  return document.activeElement === field && document.execCommand("insertText", false, text);
}
