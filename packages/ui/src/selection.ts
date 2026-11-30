import { isMac } from "./keyboard";

function collapseField(element: Element | null) {
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return;
  const end = element.selectionEnd;
  if (end !== null && element.selectionStart !== end) element.setSelectionRange(end, end);
}

export function clearTextSelection(root?: HTMLElement) {
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed &&
    (!root || root.contains(selection.anchorNode) || root.contains(selection.focusNode))) {
    selection.removeAllRanges();
  }
  // A text field retains its own range even after Dockview focuses another pane.
  if (root) root.querySelectorAll("input, textarea").forEach(collapseField);
  else collapseField(document.activeElement);
}

export function clearSelectionOnPress(event: PointerEvent) {
  if (event.isPrimary && event.button === 0 && !event.shiftKey && !(isMac && event.ctrlKey)) clearTextSelection();
}
