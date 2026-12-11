# unimux

unimux is a cross-platform workspace for Claude Code and Codex. Its local daemon owns agent processes and saved sessions behind a WebSocket API. A client can connect, disconnect, and return while a run continues.

## Run

Use Node 24.15 or later and pnpm 11. Install workspace dependencies with `pnpm install --frozen-lockfile`.

### Official installers

Run `pnpm run release:build` on macOS or Windows to build the native installer. The official app starts its bundled daemon on demand. Its desktop ID is `app.unimux.release`, which also names its daemon directory under the platform state root below. The development desktop uses `app.unimux.desktop` and the development daemon uses `unimux`. Each app has its own workspace catalog, webview storage, and session database.

### Workspace UI

Run `pnpm ui` for the browser preview at `http://127.0.0.1:1420`. Run `pnpm ui:desktop` for the native dev app on macOS and Windows after installing the [Tauri prerequisites for your platform](https://v2.tauri.app/start/prerequisites/).

Use the left sidebar to switch workspaces. Drag its right edge to resize it; each desktop window remembers its width. Toggle it with the title strip or ⌘B (Ctrl+B on Windows). Create a workspace with the title-strip plus button or ⌘N (Ctrl+N on Windows). In the desktop app, ⌘⇧N (Ctrl+Shift+N on Windows) opens a new window and ⌘W (Ctrl+W on Windows) closes the focused pane’s active tab. Drag a tab to a pane edge to split or onto a tab bar to stack it. The tab context menu also has split commands. Drag the empty space in a tab bar to move the whole pane. Each workspace remembers its layout locally.

Open Settings from the gear at the right of the title bar or with ⌘, (Ctrl+, on Windows). All workspace windows share one Settings window. Choose a color theme under Appearance, choose which providers appear in new chats under Providers, select a session title model for each enabled provider under Agents, or view global and Agent window bindings under Shortcuts. Theme changes apply across open windows immediately. The title bar shows account usage or a sign-in action for each selected provider. Hover over a provider to see reset times and model-specific limits. The composer shows the same sign-in action when its selected provider is signed out.

New Agent tabs default to the last model and effort used to send a message. The composer’s model picker lets you choose a model and then its reasoning option, when available. Other controls come from the selected model’s native capability catalog. New tabs start in the user’s home directory (`~`) unless a different working folder is supplied. The first send creates the session without a folder prompt. Use the composer folder selector or `/folder` to choose a directory before sending, or `/resume` to open a saved conversation. Use the attachment button, clipboard, or file drop for files; native image/PDF inputs are used when supported and other files are supplied as managed local references; staged files are copied into the daemon’s private data directory so drafts and queued messages survive changes to the original file. Use `/clear` to start a fresh conversation in the same tab, retaining its provider, model, settings, and working directory. The previous conversation remains available through `/resume`. After creation, the provider is fixed. Settings are shared across views of the conversation. They apply to the next turn, except for options an adapter explicitly supports changing during an active turn. Once a model is selected, Connections shows the selected provider’s apps and MCP servers on demand, including before the first message. Each entry identifies its source and any native action it supports. The context meter shows the latest measurement for the conversation.

In the active Agent pane, Enter sends when idle, steers a running turn when available, and otherwise queues behind current work. During a turn the toolbar shows Stop, Queue, and Steer. Cmd+Enter (Ctrl+Enter on Windows) explicitly queues a follow-up. Provider commands queue behind active work. Shift+Enter inserts a newline in the composer. Esc dismisses a picker or stops the active turn. Ctrl+C clears draft text and keeps attachments. The editor handles undo and redo. On Windows, selected text takes precedence for copying. Follow-ups run in order after successful completion; Stop, failure, and daemon restart leave them held for explicit **Send next**, **Return to composer**, or removal. An eligible queued follow-up can also be steered into the current turn. Pending approvals and MCP questions remain available when a tab or window closes; reopen the session to respond.

Start the daemon with the commands below before sending a message. If you override `UNIMUX_DATA_DIR`, use the same absolute path for both processes.

Run `pnpm --filter @unimux/ui exec playwright install chromium webkit` once to install the test browsers. Run `pnpm --filter @unimux/ui test` for the workspace UI tests and `pnpm --filter @unimux/ui build` for type checking and the web build. After building the daemon and UI, run `node packages/ui/scripts/bench-transcript.mjs` from the root to benchmark the Agent transcript on isolated 100,000- and 1,000,000-item SQLite sessions in both browsers.

Run `pnpm --filter @unimux/ui check:colors` to check UI color usage. After updating the [desktop icon artwork](packages/ui/src-tauri/icons/source.png), run `pnpm --filter @unimux/ui icons:generate` and commit the generated desktop icons.

### Workspace CLI

Managed Claude and Codex shells can run `unimux` directly. From a repository checkout, use `pnpm unimux` after `pnpm build`. Start the desktop app and daemon to inspect or open panes. Run `unimux --help` to see the commands available to the calling session or standalone shell.

```sh
unimux identify
unimux tree --all
unimux open source --from HEAD --to workingTree --title "Current changes"
unimux open source --ref HEAD --path README.md --pane WORKSPACE/GROUP --placement within
```

`identify` lists the open tabs displaying the caller’s session. `tree` shows their workspaces in split order. `tree --all` includes closed workspaces and works outside a managed session. The list and navigation commands support `--json`. Use the pane handle printed by the tree to target an open pane.

`open source` defaults to the shell’s working directory and splits right beside the caller, preserving focus. Pass `--placement within|right|below` to choose the placement. If zero or multiple open tabs display the session, pass `--pane`. Use `--cwd`, `--title`, `--path`, and `--sidebar open|closed` for presentation, and either `--ref` or both `--from` and `--to` for Git sources. Comparison endpoints accept Git refs, `index`, `workingTree`, and `emptyTree`. Prefix a ref with `ref:` to disambiguate. Provider runtimes receive the existing session identity as `UNIMUX_SESSION_ID` when started or resumed. The CLI uses the daemon’s authenticated loopback connection. A restricted provider shell may require approval for the command.

### Source Viewer

Open a Source Viewer through the Window API. The [window definition](packages/ui/src/windows/source/window.tsx) creates a record asynchronously so named refs are pinned before the tab opens.

```ts
const viewer = createSourceWindow(client);
windowApi.open(await viewer.create({
  title: "Composer changes",
  cwd: "/repo/src/composer",
  diff: { from: { ref: "HEAD" }, to: "workingTree" },
  path: "input.ts",
  sidebarOpen: false,
}));
```

Pass only `title` and an absolute `cwd` to browse disk, add `ref` to browse a commit, or add `diff: { from, to }` to compare endpoints. Endpoints are `{ ref }`, `"workingTree"`, `"index"`, or `"emptyTree"`. Git comparisons require Git on the daemon’s PATH. The folder scopes the tree, line totals, and optional relative `path`. The sidebar opens by default. Disk and staging follow changes while visible. Git revision expressions keep their launch commit across checkouts and tab restoration.

### Daemon

```sh
pnpm build
pnpm start
```

Install the native Codex executable and authenticate with `codex login`. Claude Code is bundled through the Claude Agent SDK. If Claude Code is signed out, run `pnpm claude:login` after building to open Anthropic's sign-in flow. unimux leaves provider credentials with the provider executable.

Use `unimux tasks` inside a managed shell to list the session’s background work. Claude can mark a terminal with `unimux tasks wait TASK_ID` when ending a turn to await its exit. This defers completion attention through Claude’s native follow-up. Use `unimux tasks unwait TASK_ID` to withdraw that wait. A terminal exit does not start a Codex turn. Subagents and workflows hold completion automatically. The daemon keeps each native parent turn in the transcript and publishes completion attention after outstanding reports are delivered.

Run `pnpm smoke codex` or `pnpm smoke claude` in a second terminal to check a live turn. Each check sends a short prompt to the selected provider and uses its normal account or API billing. `pnpm test` exercises both adapters, the bundled Claude Code executable against a loopback fixture, and daemon crash recovery without a provider account. `pnpm bench` measures forwarding for ten simulated concurrent sessions.

| Environment variable | Use |
| --- | --- |
| `UNIMUX_DATA_DIR` | Override the private per-user directory for SQLite and discovery. See [local state paths](#local-state-paths). |
| `UNIMUX_PORT` | Optional loopback port. The default of `0` selects a free port. |
| `UNIMUX_ORIGIN` | Optional exact browser origin. Requests that carry an Origin header require a match. |
| `UNIMUX_CODEX_PATH` | Path to the platform's native Codex executable. Defaults to looking up `codex` on `PATH`. |
| `UNIMUX_CLAUDE_PATH` | Absolute path to an alternative Claude Code executable that reports prompt UUIDs or command lifecycle events. |

#### Local state paths

| Platform | Default directory | Fallback |
| --- | --- | --- |
| macOS and Linux | `$XDG_STATE_HOME/unimux` | `~/.local/state/unimux` |
| Windows | `%LOCALAPPDATA%\unimux` | `%USERPROFILE%\AppData\Local\unimux` |

## WebSocket API

Read `discovery.json` in the data directory as the current user. It contains the loopback URL, protocol version, and per-process daemon token. Send one JSON-RPC 2.0 object per text frame. Authenticate with the first request.

```json
{"jsonrpc":"2.0","id":1,"method":"hello","params":{"version":14,"token":"<token from discovery.json>"}}
```

| Method | Parameters |
| --- | --- |
| `cli.help` | Optional caller `sessionId` and command `prefix`. Returns help for commands available in that context. |
| `desktop.identify`, `desktop.tree` | Caller `sessionId` for identify, optional for tree. Tree also takes `all`. The desktop reports workspace-qualified pane handles, ordered split geometry and matching tabs. |
| `desktop.open` | A `launch: { kind: "source", options }` object, `placement`, optional explicit `pane` and optional `sessionId`. Returns the opened window, workspace, pane and tab IDs. |
| `desktop.host`, `desktop.reply` | Webviews register with `enabled` on each connection, receive `desktop.request` notifications and return the correlated result. |
| `git.resolve` | Absolute `cwd` with optional `ref` or `diff: {from, to}`. Resolves revision expressions to commit IDs. Each diff endpoint is `{ref}`, `workingTree`, `index`, or `emptyTree`. |
| `git.open`, `git.close` | Open a resolved target and receive a connection-scoped `handle`. Live targets emit `git.changed` with that handle. Close it when the tab is hidden. Disconnect releases all handles. |
| `git.directory`, `git.changes` | Read the children of one directory (optional relative `path`) or the scoped comparison’s changed paths and line counts. Both take a `handle`. |
| `git.file`, `git.external` | Read the selected relative `path` on a handle, supplying `previousPath` for renamed patches. External open materializes a file from the chosen side (`from` or `to` in a comparison) under its original filename. |
| `providers.list` | Empty. Reports whether each executable is installed and runnable, whether the provider has a sign-in flow, and its opted-in app command actions. |
| `provider.titleModel` | `provider`. Returns its title model and available choices. Supply `model` to select an advertised model for future naming requests. |
| `provider.details` | `provider`. Optional absolute `cwd`. Returns provider capabilities and a model catalog with typed option descriptors, native defaults, choice descriptions, and live-change support. Discovery sends no user prompt. |
| `provider.usage.watch` | `provider`, `enabled`. A visible meter watches account usage and receives `provider.usage.changed` notifications with `{ provider, windows }`. Disabling the watch or disconnecting releases it. |
| `provider.auth` | `provider` and `action` (`status`, `start`, `cancel`, or `code`). Authenticated clients receive `provider.auth.changed` on status changes. Poll `status` while `signing_in`. Send a verification `code` only when `acceptsCode` is reported. |
| `provider.commands` | `sessionId` or `provider` and absolute `cwd`. Lists native commands and skills without submitting a turn; the adapter's explicit app overrides are excluded. Entries marked `requiresSession` need a prior conversation. |
| `sessions.list` | Optional `limit` (1–200) and exclusive `before` with the last summary's `createdAt` and `id`. Returns summaries newest first. Continue until the page is empty. Pass a limit to read a bounded page of any catalog. |
| `session.configure` | `sessionId` and a `settings` patch with the same optional controls as creation. Publishes `session.settings` to subscribers. Each turn captures the settings in effect when admitted; supported live changes are reported by the active runtime. |
| `session.create` | `provider`, absolute `cwd`, optional client-assigned `sessionId` for idempotent creation, and optional `model` and `options` (a map of option IDs to choice IDs or booleans). |
| `session.telemetry.watch` | `sessionId`, `enabled`. Enabling returns a telemetry snapshot and starts `session.telemetry.changed` notifications with `{ sessionId, state }`. Disabling or disconnecting releases the watch. Watches never start or retain a native runtime. |
| `connections.open` | `sessionId` or `provider` and absolute `cwd`. Returns a socket-scoped inspection handle. |
| `connections.read` | `handle`. Set `refresh: true` on open or manual refresh. Each group reports discovery progress (`discovering`, `ready`, or `incomplete`) independently of the rows and their connection status. Refresh after a `connections.changed` notification for the handle. |
| `connections.action` | `handle`, `connectionId`, and advertised `action`. May return an authorization URL. |
| `connections.close` | `handle`. Releases the inspection. Disconnect releases all handles. |
| `session.subscribe` | `sessionId`. Returns a snapshot and starts live `session.event` notifications. The snapshot includes the latest completed or failed turn even when its item falls outside the timeline page. |
| `session.unsubscribe` | `sessionId`. |
| `session.history` | `sessionId`, optional exclusive `before` and `after` sequences and `limit`. Reads backward by default, or forward from `after`. Results are chronological. Use `historyBefore` to continue backward. |
| `attachment.stage` | Absolute local `path` selected by the user. Returns immutable attachment metadata (ID, name, MIME type, size). |
| `attachment.upload` | `uploadId`, `name`, `mimeType`, `size`, `offset`, and bounded base64 `data`. Final chunk returns an immutable staged attachment and draft capability. |
| `attachment.upload.abort` | `uploadId`. Abandons an incomplete upload. |
| `session.send` | `sessionId`, unique `clientMessageId`, and `text`. Set optional `literal: true` to pass leading slash syntax as prompt text. Optional `attachments` are staged references. Optional `delivery: "queue"` queues behind current work; `delivery: "steer"` requires `expectedTurnId` from the current session snapshot and targets only that foreground turn. Returns a `turnId` on durable admission, not proof of native delivery. Reuse the same ID and payload to recover a lost receipt. |
| `session.command` | `sessionId`, unique `clientMessageId`, opaque `commandId` from the provider catalog, and `text` (the complete slash invocation, including arguments). Supports optional `attachments` and `delivery: "queue"`. Uses the same receipt rules as `session.send`. |
| `session.queue.remove` | `sessionId` and `clientMessageId`. Removes an unsent follow-up. |
| `session.queue.withdraw` | `sessionId`, `clientMessageId`, and unique `withdrawalId`. Atomically returns an unsent follow-up; retry with the same ID to recover the receipt. |
| `session.queue.steer` | `sessionId`, `clientMessageId`, and `expectedTurnId`. Promotes an eligible queued message into the current turn using native steering. |
| `session.queue.start` | `sessionId`. Starts the oldest held follow-up when idle. |
| `session.background.list`, `session.background.await` | List background tasks for `sessionId`, or set the wait marker with `workId` and `waiting` if the session’s provider enables that command. |
| `session.background.stop` | `sessionId`, `workId`. Stops an independently tracked task only when the provider advertises a native, task-scoped stop. |

| `session.interrupt` | `sessionId`, `turnId`. Returns whether the daemon accepted the interrupt. Watch for terminal status. If the turn does not settle within five seconds, the daemon attempts to retire its provider runtime. |
| `session.item.text` | `sessionId`, `itemId`, observed `revision`, and UTF-16 `offset`. Returns a bounded `text` suffix and the current total `length` of a streaming assistant message. Newer streaming revisions preserve its prefix. Read the settled revision for authoritative final text. |
| `session.item.read` | `sessionId`, `itemId`, `revision`, `offset`. Reads a page of the complete deferred item body. |
| `attachment.url` | `file`, optional `sessionId`. Returns a signed, range-readable local media URL for a conversation attachment or staged draft. |
| `html.preview.url` | No parameters. Returns the loopback URL for an isolated HTML widget document. |
| `session.file.url` | `sessionId`, `source`. Returns a signed, range-readable URL and MIME type for a readable local file. Relative paths resolve from the conversation directory. |
| `session.respond` | `sessionId`, `requestId`, and `response` of `{ "choice": "..." }`, `{ "answers": { "question-id": ["..."] } }`, `{ "form": { "field": "value" } }`, or `{ "cancel": true }`. Message-mode question answers may include staged `attachments` when supported. A form response can include `scope: "session"` or `"always"` only when the native request explicitly advertises that scope. |
| `session.close` | `sessionId`. Stops the runtime and keeps the saved conversation. |
| `session.reopen` | `sessionId`. Makes a closed session eligible for another prompt. |

Assistant replies can mix Markdown with HTML. Adjacent HTML elements share one document, including across blank lines. Widgets show their styling and controls as the reply streams. Scripts activate when Markdown resumes or the reply finishes. Fenced HTML stays available to read and copy. A remounted example starts with its original state.

Session telemetry reports context usage and runtime settings independently of the transcript. Snapshots have increasing revisions within a daemon instance. The daemon persists the latest context measurement across restarts. Connections are read from the provider for each inspection. The client can retain the current view during a refresh and disable actions on unavailable results.

Session snapshots include canonical conversation items, queued follow-ups, and outstanding interactions. The shared conversation reducer projects live notifications into the same item shape used by durable history. Every item has a stable `id`, initial `sequence` and `at`, and latest `revision`; history pagination uses the initial sequence and merges by revision. Streaming messages and activity deltas are checkpointed in bounded batches and terminal updates are committed before publication. Snapshots include active items and outstanding requests even if they predate the current history page. Resubscribe on reconnect and reset the live cursor when the daemon's `instanceId` changes. The daemon upgrades the previous transcript table into canonical items without discarding conversation history.

Providers translate native message phase, delivery, tools, reasoning, plans, file changes and image outputs into the shared contract. Clients own the presentation, including folding completed commentary and work while preserving final answers and explicit partial answers. File changes are stored with their activity. Large conversation bodies are kept separately from timeline metadata and read by revision in bounded pages. Uploads and native media outputs use immutable attachment storage. Markdown embeds and links read the original local file on demand. Logical RPC messages are split into ordered bounded transport frames when necessary. External Markdown media is never fetched by the daemon. Explicit native web citations remain distinct from ordinary Markdown links. The activity description is derived from provider metadata rather than another model call. Background tasks are canonical conversation items updated independently of foreground turn status. Their original turn is retained when known; active tasks remain in snapshots even outside the loaded history page. Only the provider owns native task identities and stop capabilities. Loss of runtime authority marks unfinished tasks unconfirmed, not completed.

`queue.changed` replaces the queue; `message.delivery` updates the steer’s persisted delivery state (`pending`, `accepted`, `applied`, `rejected`, or `uncertain`). Unconfirmed steers are never automatically replayed. A provider echo is required to mark a steer applied. `turn.phase` communicates startup, execution and interruption-in-progress, with timing in `activeTurn`.

Permission choices are provider-defined. Full access is an explicit selection rather than an app default, and is offered only when native policy allows it. Codex restores the provider's original sandbox and approval policy when returning to default permissions; Claude maintains its native permission mode independently of temporary Plan mode. The client displays caution metadata without provider-specific logic.

A terminal `session.status` event carries the settled turn ID, outcome and, for new turns, start time. A failed turn may also include a typed `errorCode` for recovery in the client. The daemon commits any remaining partial messages, unfinished foreground activity states (marked unconfirmed if completion evidence is absent), and the terminal status in one transaction. If storage is temporarily busy, `turn.settlementPending` and the snapshot's `settlementPending` indicate that the turn still holds the session. The daemon retries briefly, and another prompt or close can retry the same settlement. Crash recovery marks unfinished turns interrupted and leaves resubmission to the client. Large bodies remain available through revision-scoped pages; the daemon does not truncate a turn at an application-defined output limit.

The daemon polls account usage over HTTPS every five minutes while at least one window watches that provider. Watches share a snapshot. A running agent can update a single quota window immediately. Named model-specific allowance buckets are separate from the general account quota. Quota polling is independent of model discovery and authentication checks. Claude reads its native subscription login (including macOS Keychain), and Codex reads the ChatGPT login in its active home's `auth.json`. Credential stores unavailable to the reader can still receive live updates. These readers follow Paseo’s [Claude](https://github.com/getpaseo/paseo/blob/cfd4efe2891f8756d1fd422432159ae13c9040d6/plugins/claude-usage-source/server/usage.ts) and [Codex](https://github.com/getpaseo/paseo/blob/cfd4efe2891f8756d1fd422432159ae13c9040d6/plugins/codex-usage-source/server/usage.ts) usage sources.

A new prompt resumes the provider's saved conversation by ID. After five minutes of inactivity, the daemon can release an idle provider process once the provider confirms that work has settled. Sessions with live background work or an uncertain provider state keep their runtime. Codex Stop also waits for cleanup of background terminals owned by the interrupted turn. If the adapter cannot confirm cleanup, the daemon attempts to retire the runtime before admitting another prompt.

Claude and Codex keep control over their configured sandbox and permission policies. unimux surfaces tool approvals and structured questions from both. An approval can carry the native tool's `itemId`. Its structured `detail` describes the exact command, directory, network destination, file changes, permissions or tool input. Provider-authored `choices` carry an opaque decision ID, label, effect (`allow`, `deny`, or `stop`) and scope for an allow. Only the advertised decision IDs are accepted. The approval card keeps broader grants separate from approving once; it does not expand native permission scopes. Denial rejects the requested operation, while a native stop decision or an explicit foreground interrupt stops work. Claude retains complete tool input, and Codex retains the precise correlated native request. The daemon does not cancel valid requests merely because a window disconnects or no foreground turn exists. Providers own withdrawal and native permission decisions. Both providers support structured MCP forms and user-opened HTTPS URL interactions. The daemon cancels actions it cannot accurately represent, including specialized Codex terminal-input requests and unsupported MCP schemas. Interaction requests and their resolutions are durable. Live native callbacks expire on daemon restart; message-mode asynchronous questions survive and atomically admit an explicit answer as native steering when available, or a regular follow-up otherwise. Unsent question drafts are stored per tab, excluding secret values. Secret question answers and MCP form values are not written to interaction history.

### Provider capability and input ownership

The provider registry supplies the model and capability catalog. A provider implements the session contract, advertises native attachment MIME types, file-reference support, and steering, and translates input through a shared attachment-prompt builder. The original message and attachments are persisted independently of provider-only file context. The daemon owns admission, receipt deduplication, SQLite FIFO queue transactions, attachment storage, and session-scoped interaction lifetimes. The UI renders the provider catalog and generic interaction types. Only provider adapters handle native IDs or provider-specific command execution.

Managed attachment references store the chosen folder ID and original filename under the daemon's `attachments/` directory. New content normally claims the first eight hex characters of its SHA-256 digest. A prefix collision uses the full digest. Drafts, previews, and queued messages reuse the saved path. Uploads and previews transfer bounded chunks or byte ranges; the app does not impose a total attachment, prompt, output, queue, or interaction quota. Native capability restrictions and file-access authorization still apply.

## Implementation references

The [daemon plan](docs/daemon-plan.md) records requirements, commit boundaries, and the source references. [Paseo](https://github.com/getpaseo/paseo) informed the provider interface and transport design. [T3 Code](https://github.com/pingdotgg/t3code) informed the reconnect and restart behavior. [OpenAI's App Server](https://learn.chatgpt.com/docs/app-server) and [Anthropic's Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) define the provider protocols. Run `node scripts/generate-codex-types.mjs` with a supported Codex binary to refresh the checked-in subset of generated types.
