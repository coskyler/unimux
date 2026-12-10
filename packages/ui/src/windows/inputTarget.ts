// A retained Dockview panel lives in an overlay, outside its tab strip's DOM subtree.
export function isWindowInputTarget(root: HTMLElement | null, target: HTMLElement) {
  if (!root) return false;
  if (root.contains(target) || target === document.body) return true;
  const id = root.closest<HTMLElement>(".window-host")?.dataset.panelId;
  return !!id && target.matches('[role="tab"][aria-selected="true"]')
    && target.querySelector<HTMLElement>(".pane-tab")?.dataset.panelId === id;
}
