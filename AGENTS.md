# unimux

unimux is a cross-platform, local-first desktop manager for Claude Code and
Codex sessions.
Workspaces organize split panes, and a pane can hold multiple tabs with one
visible at a time. New tabs open the Agent window. The daemon manages
sessions started through unimux and can resume saved conversations.

## Collaboration

- Verify requirements, intent, and system behavior against available evidence.
  Clarify unresolved ambiguity before acting on it.
- If the user appears unaware of a tradeoff that could change their decision,
  pause before starting implementation. Explain the constraint, how each viable
  option affects the requested outcome, and which option you recommend. Wait
  for the user to choose before proceeding.
- Form an independent recommendation grounded in the code, requirements, and
  evidence when discussing approaches or resolving ambiguity.
- Evaluate the user's suggestions critically. If a premise appears incorrect
  or another approach is better supported, explain the disagreement and tradeoffs.
- Maintain a well-supported recommendation when challenged. Revise it when
  evidence, requirements, or constraints change, and be explicit when the
  evidence does not establish a clear preference.

## Architecture

- [UI](packages/ui) is a React and TypeScript client with a browser preview
  and a Tauri desktop shell for macOS and Windows. Dockview manages pane and tab
  layout. The Tauri process owns the shared desktop workspace catalog and
  authorizes saves from the window displaying a workspace. The browser preview
  uses browser storage. The Agent window owns session setup and renders the
  transcript and controls using the shared agent client.
- [Settings](packages/ui/src/settings/Settings.tsx) opens on demand. The window reveals its
  navigation independently of the selected tab. The [section registry](packages/ui/src/settings/Sections.tsx)
  loads controls on activation. Mounted sections own their subscriptions and loading feedback.
  Only expanded provider rows in Settings monitor login status.
- [Mobile](packages/mobile) owns the portrait iOS shell, host selection, chat lists
  and device-local drafts. It reuses the [chat client and view](packages/ui/src/chat.ts)
  without a local daemon or workspace. Scope drafts and pending receipts to the
  enrolled identity and host. Only the live directory can authorize connections.
  The [mobile gateway](packages/mobile/network) routes WebSockets and signed media
  through the shared embedded node and checks live streams independently of host
  discovery. The iOS bridge owns the Keychain key and reports network changes.
  The [mobile transport](packages/mobile/src/network/transport.ts) binds one
  host and reports failed handshakes to the [network hook](packages/mobile/src/network/useNetwork.ts),
  which owns native service recovery. The shared agent client owns reconnection
  and subscription recovery.
  The compiled Tauri identifier selects the host port and Tailscale device name.
  Keep the dev and official apps isolated even when a personal signer rewrites
  their installed bundle identifiers.
- [Daemon](packages/daemon/src/daemon.ts) owns process lifetime and the authenticated loopback transport.
  The [host service](packages/daemon/src/hosts/service.ts) owns the global Tailscale opt-in,
  incoming grants scoped to the enrolled user and device, listener lifetime and host discovery.
  The [embedded node](packages/tailnet) owns Tailscale identity, same-user verification
  and verified streams. Its [desktop helper](packages/tailnet/cmd/unimux-tailnet)
  owns credential storage and passes streams to the [daemon](packages/daemon/src/hosts/embedded.ts).
  Keep helper startup and all Tailscale calls behind opt-in, including manual refresh. A local socket bound
  to a peer exclusively forwards that peer's frames. Remote signed media is streamed
  through loopback to retain the webview security policy. The network endpoint exposes only
  the remote method sets of its services. Keep provider administration and usage local.
  The [agent service](packages/daemon/src/services/agent/service.ts) owns provider runtimes, session state, and media access. The [session manager](packages/daemon/src/services/agent/sessions/manager.ts)
  owns turn admission, durable follow-up queues, session-scoped interactions, interrupts, and recovery. SQLite stores canonical conversation items, prompt receipts, and queues. The shared
  conversation reducer owns item identity, anchor and revision semantics; the daemon
  checkpoints streamed items and commits terminal state before publishing. Clients
  project the same items into the transcript. Persist interaction resolutions, not
  live callbacks or secret responses. Message-mode questions survive runtime retirement.
  Large conversation bodies are separated from timeline metadata and retrieved by revision.
  Native media output and user uploads use the immutable attachment store. Markdown file references
  live in the original message text. The daemon resolves local files on demand and serves range reads.
  Background work is a canonical conversation item independent of foreground settlement;
  adapters own native task identity, lifecycle and scoped stop. The composer indicator
  projects active items from the same history rather than maintaining a second task store.
- The [Git service](packages/daemon/src/services/git/service.ts) owns scoped source reads, revision resolution, and live directory/index watches.
  The [Source Viewer](packages/ui/src/windows/source/window.tsx) pins refs before opening and persists its target, selected path, and sidebar state.
  Visible tabs hold connection-scoped handles and release them when hidden.
- [Providers](packages/daemon/src/services/agent/providers/types.ts) implement a common
  adapter interface. Each provider uses the CLI installed on the daemon host.
  The Claude adapter passes the same [executable](packages/daemon/src/services/agent/providers/claude/executable.ts)
  used for authentication to the Agent SDK for discovery and sessions. Codex uses App Server
  over stdio. Adapters manage process and native conversation lifecycles
  and translate provider events into shared types. Only explicit native citation
  evidence becomes structured web citations; ordinary Markdown links are never
  inferred to be citations. Provider capabilities govern
  steering, native attachment MIME types, and file-reference support. The shared
  attachment-prompt builder separates native inputs from managed file references;
  adapters translate the native blocks. Persist the user’s original message and
  structured attachments, never provider-only path annotations. Adapters own native
  turn/request correlation.
  Provider adapters explicitly opt into shared app command actions and identify
  the exact native command IDs they replace. Keep native identities distinct
  from invocation spellings; a single UI catalog allocates collision-free
  spellings for app actions, provider commands, and skills. Do not infer an
  override from a matching name. Adapters advertise composer slash names on
  model option descriptors. Route those commands through the same controls as
  clicks so availability, toggles, and pickers stay in sync.
  Local `/clear` retargets only the invoking tab
  to a fresh setup; old sessions and their pending work remain resumable.
  The manager owns queue admission and settlement; provider callbacks remain
  live independently of view subscriptions. Reacquire the authoritative managed
  session after asynchronous preflight; commit admission synchronously. Bind
  steering to the client’s expected turn and persist provider delivery evidence
  separately from admission. Never infer permission decisions
  from UI presence or convert a native request into a less specific approval.
- Provider adapters discover models, supported settings, and account quotas without creating a conversation.
  Adapters can implement `readUsage` for direct quota reads and use `ProviderConfig.onUsage` to report
  partial measurements or request a refresh. The daemon shares polling, retry and reset
  scheduling, merging, and subscriptions across windows.
  The [login registry](packages/daemon/src/services/agent/providers/registry.ts) binds one adapter
  instance to each login. Provider IDs identify integrations. Use the immutable login ID for
  conversation ownership, native launches, caches, subscriptions, commands and preferences.
  The default login shares the CLI profile. Adapter factories isolate added logins and verify
  native account evidence against the stored identity. Never reroute a draft, retry or saved
  session to a different login. Provider and login switches govern new sessions.
  The daemon owns the login catalog and each conversation’s login and saved settings.
  The registry caches [model catalogs](packages/daemon-protocol/src/agent/settings.ts)
  by login and working directory. Adapters translate native evidence into options,
  defaults and input formats for each model. Each option declares how the UI remembers
  the choice within a host and login. The default scope is per model. Session-only
  choices stay with their draft or conversation. Roles govern presentation.
  The session manager validates settings against the catalog at admission, including
  when dispatching queued turns. Steering uses the active turn’s input formats.
  Permission choices and native application share adapter-owned definitions. Honor provider
  restrictions and restore the native baseline when leaving an overriding mode.
  The daemon maintains [runtime telemetry](packages/daemon/src/services/agent/sessions/telemetry.ts)
  independently of transcript history. It separates the active turn’s requested settings,
  including supported live edits, from settings observed on the attached runtime.
  A successful write alone cannot confirm what the provider applied.
  Runtime retirement clears applied settings and marks context measurements stale.
  Only context measurements persist across daemon restarts. Native runtime identity scopes
  reads and MCP actions. MCP actions require native adapter support. Model-specific quota
  buckets remain distinct from account quotas.
- [Daemon protocol](packages/daemon-protocol/src/index.ts) defines the shared WebSocket
  schemas and event types. The [WebSocket API reference](docs/websocket-api.md) describes the
  client contract. The daemon publishes its loopback token locally.
  Tailscale peers authenticate separately using their device identities. The first request is an authenticated `hello`.
  Logical messages can span bounded transport frames.
  Clients resubscribe from a fresh snapshot after reconnecting, track events
  by sequence, and reset their live cursor when the daemon instance changes.
  Agent tabs persist the pending prompt and its ID before creating a session or sending.
  Retries reuse the original session ID and message receipt.
- The Tauri [agent client](packages/ui/src-tauri/src/agent_client.rs) authenticates
  locally and forwards frames to one shared client per host per webview. The
  [host registry](packages/ui/src/agentClient/hosts.ts) owns client identity and
  availability. The shell observes local accounts. Each Agent tab binds its client
  and provider catalog to the selected host. Scope session, login, preference and
  attention keys by host. Agent tabs persist the host and their own unsent draft
  alongside setup or session ID through the Window API. Tab lifetimes
  control transcript subscriptions; the shared window attention controller follows window records
  so completion signals survive tab and workspace changes. The agent service owns session lifetimes.
  The [session list](packages/ui/src/agentClient/sessionList.ts) shares one summary watch per host
  between `/resume` and the mobile list. The host stores a read cursor per chat independently
  of workspace notices. Only the active, visible chat acknowledges results and requests.
  The Agent window projects canonical conversation items into one ordered timeline. The
  [timeline model](packages/ui/src/windows/agent/timelineModel.ts) applies the same turn
  disclosure rules to loaded rows and evicted pages, preserving chronology. Each tab's
  [history](packages/ui/src/windows/agent/transcriptHistory.ts) owns page requests, retention
  and recovery. [Transcript geometry](packages/ui/src/windows/agent/transcriptGeometry.ts)
  computes the visible rows and nearby pages. Only the
  [scroll hook](packages/ui/src/windows/agent/useTimelineScroll.ts) writes the transcript offset.
  The shared session subscription retains recent items and unfinished operations independently
  of readers. Pending questions appear one at a time above the composer. Resolved questions
  appear at their original timeline positions. Other unresolved interactions remain inline.
  Response locks are shared by panes until the daemon closes the request.

## Repository conventions

- Unimux is an agent manager, not an additional quota or content gate. Do not
  impose arbitrary application-level limits on prompt length, output, attachments,
  generated media, queued messages, interactions, or conversation history.
  Preserve provider output faithfully; use streaming, pagination, disk-backed
  storage, backpressure, and lazy rendering rather than dropping or truncating
  content. Bounded chunks, working sets, and caches are implementation details,
  not limits on the total content a user can access. Respect provider-enforced
  capabilities and restrictions, file-access authorization, and platform/resource
  constraints. Report unavoidable failures explicitly rather than silently
  discarding data.
- unimux is in early development. Replace superseded schemas and APIs directly.
  Add migrations, legacy readers, or compatibility shims only when explicitly
  requested. An incompatible local development state format may start fresh.
- Design shared behavior and development commands to work across platforms.
  Keep platform differences at integration boundaries such as native window
  controls, executable discovery, and local state paths.
- Use the pnpm version pinned in `package.json` and commit lockfile updates
  with dependency changes.
- Give each distinct logical change its own commit, including its relevant tests
  and documentation. Use Conventional Commits with a scope where helpful.
  Keep PR descriptions concise with the problem, resulting behavior, and relevant validation.
- Always keep the development and official apps on separate daemons and data directories.
  Agent shells inherit `UNIMUX_DATA_DIR` from the app that started them. When launching
  or restarting the dev app or daemon, unset it for the dev default or explicitly set
  both to the same dedicated dev directory. Verify the app connects to the dev daemon.
- When restarting a running desktop app for verification, preserve its window bounds,
  display, and macOS Space. Use an isolated preview if the original placement cannot be restored.
- Use Playwright for browser automation. Find setup and check commands in
  the [root README](README.md).

## Documentation and comments

- Keep setup, configuration references, and check commands in the root README.
  Use `AGENTS.md` for lasting project context and instructions. Avoid per-folder
  READMEs and duplicate guidance.
- Document the current state. Replace stale material when behavior changes
  and omit histories of previous implementations or abandoned approaches.
  A code change alone does not require a documentation change.
- Base rules on explicit human instructions or agreed project conventions.
  Record a rationale only when a human agreed to it, it affects enduring
  architecture, and it prevents a concrete mistake the code would not reveal.
- Document what readers cannot readily discover in code. Link to the relevant
  implementation, configuration, or spec. Keep comments short and local
  to non-obvious constraints or consequences that matter to future edits.
- Use the shared protocol and existing API documentation for the wire contract.
  Explain proposed deviations from an agreed product or API spec and get the
  user's approval before changing the spec or implementing a deviation.

## Workspace UI

- Dockview owns pane and tab placement. Each panel ID identifies a window
  record, and the window host renders its registered React component. Keep
  window kinds out of workspace and tab code. App features open registered
  types through `useWindowApi().open`. The [workspace CLI](packages/daemon/src/cli/main.ts) locates
  a provider shell by its Unimux session ID against live tabs. The daemon’s
  [CLI catalog](packages/daemon/src/cli/catalog.ts) defines command defaults for both help and execution.
  Adapters can override individual commands and append instructions to the shared agent prompt. The desktop catalog
  identifies open workspaces, and each webview owns its live layout and applies
  placement. Qualify Dockview group IDs with their workspace ID for external callers.
  Any window type can call
  `useWindowApi().requestAttention(windowId)`. The shared attention controller owns unread state.
  [Workspace focus](packages/ui/src/workspace/focus.ts) combines OS window focus with Dockview's active tab.
  Window hosts subscribe to it, and attention checks it when each notice arrives. Clicking a pane or its tab,
  pressing a non-modifier key, entering text, or pasting into the active pane acknowledges that tab’s
  existing notices. Within a workspace, tabs showing the same source
  share focus suppression and acknowledgment for matching notices, which count once in the workspace.
  The desktop host saves unread notices and observation cursors by tab ID in the workspace
  catalog. Notice and board revisions are independent so a layout save cannot undo an acknowledgment.
  Each open workspace observes its own sources. One native window observes the unopened workspaces.
  That same observer counts distinct sessions whose daemon `workState` is `working`.
  The sidebar and title bar share those counts independently of durable notices.
  An optional abort signal withdraws a notice when
  its condition ends; acknowledging attention never resolves the underlying operation.
  Window components save small JSON values
  through the host. Use `runTask` for async work that writes tab state during a workspace change.
  Its checkpoint flushes state before an external side effect. The desktop host applies each
  authorized change to the latest catalog and replaces the single state file atomically.
- Each workspace can be displayed in at most one native window. Opening the active
  workspace in a new window moves it intact and selects a neighbor in the original
  window. A workspace open elsewhere focuses its existing window.
- Closing the last tab deletes its workspace. Deletion, moving the active workspace,
  and New Window find the next available workspace in the desktop catalog.
  Search below the current row first, then above it starting with the closest
  row. Start at the top when the source window has no workspace. Skip open
  workspaces and show the create workspace page when none are available.

- Text fields support native text selection. Window components opt readable content into selection with
  `data-selectable` and own any pane-specific Select All behavior. Keep shell text and controls unselectable.
  The shell clears selection on a plain primary press, on leaving a pane, and on window blur.
  Window components receive `isActive` only for the selected tab of the focused OS window.
  Register pane-scoped keyboard commands with `useWindowCommands`. The host routes unhandled keys
  to the active tab. A command set can opt its own editor into shortcut handling.
  The window host routes clipboard and file-drop events to an opt-in intake hook; each window declares
  accepted file types and owns its handling. Keep non-file drag events available to Dockview.

### Color tokens

- Every authored UI color must come from [tokens.css](packages/ui/src/design/tokens.css).
  Color literals are forbidden anywhere else, including CSS declarations and
  fallbacks, JSX and inline styles, browser metadata, native configuration,
  and SVG fills and strokes. This includes named colors, transparency,
  shadows, and colors inside gradients.
- Reference a token or inherit a token-backed color with `currentColor` or
  `inherit`.
- Choose tokens by their intended visual role. Share a token only when its
  uses should change together across themes. Keep unrelated roles independent
  even when their colors match today. Add a color token only
  for a distinct role or a contrast requirement the existing palette cannot meet.
- Use `--canvas` for panes, tab bars, and recessed fields. Use `--surface` for
  the title bar, sidebar, menus, dialogs, and controls. Use `--surface-hover`
  and `--surface-selected` for interactive states.
- Use `--text` and `--text-muted` for foregrounds. Use `--border` for subtle
  separators and `--border-strong` for visible control boundaries and sash feedback.
- Use `--accent` for the focused pane's active-tab marker and drop outline.
  Use its derived `--drop-fill` for the drop preview.
  Share `--scrim` across shadows and modal backdrops. Use `--transparent` for
  transparent paint.

### Components

- Inherit `--font-ui` for application text. Use the semantic tokens for shared
  type sizes, control dimensions, and popup spacing.
- Use [Button and IconButton](packages/ui/src/design/Button.tsx) for actions.
  Use the solid accent primary style for the main action, secondary for
  alternatives, and ghost for actions embedded in toolbars and lists.
  Use [Input](packages/ui/src/design/Input.tsx) for single-line text fields.
  Shared control styles live in [controls.css](packages/ui/src/design/controls.css).
- Opt controls into hover hints with the shared [Tooltip](packages/ui/src/design/Tooltip.tsx).
  Pass text or formatted React content and an optional hover delay in milliseconds.
  Keep accessible names on the controls themselves. Mobile opts into
  [TouchControls](packages/ui/src/design/touch.ts) for hold previews and picker focus.
  Preserve the keyboard state when choosing a composer setting. Reserve
  `tapToToggle` for information-only triggers.
- Use [Dialog](packages/ui/src/design/Dialog.tsx) for modal flows. It owns the
  backdrop, title, dismissal and focus handling. Use the shared controls inside it.
  Use `--radius-control` for controls and rows, `--radius-surface` for surfaces
  including dialogs, popups, cards, and chat, and `--radius-round` for pill
  buttons and rounded indicators. Use `--radius-window-overlay` for shared
  window outlines, including attention rings, file-drop overlays, and Dockview
  drop previews.
  The shared `--corner-shape` token applies squircle corners to all radii,
  with ordinary rounded corners as the fallback in older webviews.
  Surface rounding is independent of button dimensions. Use
  `--surface-pill-padding` when a pill button sits against a
  surface's corner.
- The document is a fixed dashboard. Opt scrollable content into vertical
  or horizontal scrolling using [scroll.css](packages/ui/src/design/scroll.css).
  Keep scrollbar styling there, and isolate independent scroll regions without
  blocking nested content from scrolling its containing region.
- Anchor app menus with [PopupSurface](packages/ui/src/design/PopupMenu.tsx).
  It and Tooltip share the [overlay boundary](packages/ui/src/design/overlay.ts)
  supplied by the pane host. Shell and Settings overlays use the viewport.
- Share popup row content through [PopupRow](packages/ui/src/design/PopupRow.tsx).
  [PopupList](packages/ui/src/design/PopupList.tsx) owns type-to-search, keyboard navigation,
  and active row focus for choice pickers and popup actions. Dockview owns tab overflow
  detection and its trigger. Overflow rows allow selecting the tab and
  closing it independently.
- Pass the workspace theme through Dockview's `theme` option. Shared menu
  surfaces live in [popup.css](packages/ui/src/design/popup.css). Dockview tab
  and overflow behavior styles live in [dockview.css](packages/ui/src/dockview.css).
- Preserve Dockview's pane and tab behavior when changing presentation.
  WorkspaceBoard observes the CSS-sized workspace and resizes Dockview before
  paint. Use native window configuration for platform chrome and keep the
  webview's in-window drag events available to Dockview.
- Verify each menu's commands, dismissal, and focus when changing its
  interaction. Check pane rearrangement and saved layout restore when
  changing the tab strip or Dockview integration.
