# Workspace UI

- Use the semantic tokens in [tokens.css](src/design/tokens.css) for shared
  colors, type, control dimensions, and popup spacing.
- Use the shared [buttons](src/design/Button.tsx) and [dialog](src/design/Dialog.tsx)
  for controls with matching behavior. Shared control and field styles live
  in [controls.css](src/design/controls.css).
- Share popup row content through [PopupRow](src/design/PopupRow.tsx).
  [PopupActions](src/design/PopupActions.tsx) provides keyboard handling for
  command rows inside Dockview's context menu. Dockview owns tab overflow
  detection and its trigger. Overflow rows allow selecting the tab and
  closing it independently.
- Pass the workspace theme through Dockview's `theme` option. Put
  Dockview-specific selectors in [dockview.css](src/dockview.css), where both
  tab popup surfaces share a rule. The popups mount in the outer shell
  alongside the pane grid.
- Preserve Dockview's pane and tab behavior when changing presentation.
  WorkspaceBoard observes the CSS-sized workspace and resizes Dockview before
  paint. Use native window configuration for platform chrome and keep the
  webview's in-window drag events available to Dockview.
- Verify each menu's commands, dismissal, and focus when changing its
  interaction. Check pane rearrangement and saved layout restore when
  changing the tab strip or Dockview integration.
