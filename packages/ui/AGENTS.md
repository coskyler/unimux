# Workspace UI

## Color tokens

- Every authored UI color must come from [tokens.css](src/design/tokens.css).
  Color literals are forbidden anywhere else, including CSS declarations and
  fallbacks, JSX and inline styles, browser metadata, native configuration,
  and SVG fills and strokes. This includes named colors, transparency,
  shadows, and colors inside gradients.
- Reference a token or inherit a token-backed color with `currentColor` or
  `inherit`. Choose by visual role across components. Add a color token only
  for a distinct role or a contrast requirement the existing palette cannot meet.
- Use `--canvas` for panes, tab bars, and recessed fields. Use `--surface` for
  the title bar, sidebar, menus, dialogs, and controls. Use `--surface-hover`
  and `--surface-selected` for interactive states.
- Use `--text` and `--text-muted` for foregrounds. Use `--border` for subtle
  separators and `--border-strong` for visible control boundaries and sash feedback.
- Use `--accent` for the focused pane's active-tab marker and drop outline.
  Use its derived `--drop-fill` for the drop preview.
  Share `--scrim` across shadows and modal backdrops. Use `--transparent` for
  transparent paint. Resolve `--app-icon-surface` and `--app-icon-mark` when
  generating the native app icons.

## Components

- Inherit `--font-ui` for application text. Use the semantic tokens for shared
  type sizes, control dimensions, and popup spacing.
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
