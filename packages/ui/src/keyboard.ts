export const isMac = /Mac/.test(navigator.platform);

export function isSelectAll(event: KeyboardEvent) {
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return primary && !event.altKey && !event.shiftKey && !event.isComposing && event.key.toLowerCase() === "a";
}

export function isTextField(element: HTMLElement) {
  return element.isContentEditable || element.matches("input, textarea, select");
}

export function limitSelectAll(event: KeyboardEvent) {
  if (event.defaultPrevented || !isSelectAll(event)) return;
  const target = event.target;
  if (!(target instanceof HTMLElement) || isTextField(target)) return;
  event.preventDefault();
  const region = target.closest("[data-selectable]");
  if (region) window.getSelection()?.selectAllChildren(region);
}
