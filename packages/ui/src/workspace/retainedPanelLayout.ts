import type { DockviewGroupPanel } from "dockview-react";

// Dockview positions retained content one frame after it lays out the grid.
export function alignRetainedPanel(group: DockviewGroupPanel) {
  const panel = group.activePanel;
  if (!panel || panel.api.renderer !== "always" || !panel.api.isVisible || panel.api.location.type !== "grid") return;

  const overlay = panel.view.content.element.closest<HTMLElement>(".dv-render-overlay");
  if (!overlay?.parentElement) return;
  const pane = overlay.ownerDocument.getElementById(group.model.contentContainerId)?.getBoundingClientRect();
  if (!pane?.width || !pane.height) return;
  const origin = overlay.parentElement.getBoundingClientRect();
  Object.assign(overlay.style, {
    left: `${pane.left - origin.left}px`, top: `${pane.top - origin.top}px`,
    width: `${pane.width}px`, height: `${pane.height}px`, visibility: "",
  });
}
