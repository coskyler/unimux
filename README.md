# unimux

unimux is a cross-platform workspace for Claude Code and Codex. Its local daemon owns agent processes and saved sessions behind a WebSocket API. A client can connect, disconnect, and return while a run continues.

## Run

Use Node 24.15 or later and pnpm 11. Install workspace dependencies with `pnpm install --frozen-lockfile`.

### Workspace UI

Run `pnpm ui` for the browser preview at `http://127.0.0.1:1420`. Run `pnpm ui:desktop` for the native dev app on macOS and Windows after installing the [Tauri prerequisites for your platform](https://v2.tauri.app/start/prerequisites/).

Use the left sidebar to switch workspaces and the title strip to hide or show it. Drag a tab to a pane edge to split or onto a tab bar to stack it. The tab context menu also has split commands. Drag the empty space in a tab bar to move the whole pane. Each workspace remembers its layout locally.

Use the provider selector at the bottom of the sidebar to choose which providers appear in new chats. Each row shows its account quota windows or a sign-in action. The composer shows the same sign-in action when its selected provider is signed out.

New Agent tabs default to the last model and effort used to send a message. The composer’s model picker lets you choose a model and then its effort level. The first send asks for a folder if needed and creates the session. Use `/folder` to choose a directory in advance or `/resume` to open a saved conversation. After creation, the provider is fixed. Model, effort, permissions, speed, and Agent/Plan mode are shared across views of the conversation and apply to its next turn.

Start the agent daemon with the commands below before sending a message. If you override `UNIMUX_DATA_DIR`, use the same absolute path for both processes.

Run `pnpm --filter @unimux/ui exec playwright install chromium webkit` once to install the test browsers. Run `pnpm --filter @unimux/ui test` for the workspace UI tests and `pnpm --filter @unimux/ui build` for type checking and the web build.

Run `pnpm --filter @unimux/ui check:colors` to check UI color usage. After editing the icon source or its color tokens, run `pnpm --filter @unimux/ui icons:generate` and commit the generated desktop icons.

### Daemon

```sh
pnpm build
pnpm start
```

Install the native Codex executable and authenticate with `codex login`. Claude Code is bundled through the Claude Agent SDK. If Claude Code is signed out, run `pnpm claude:login` after building to open Anthropic's sign-in flow. unimux leaves provider credentials with the provider executable.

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
{"jsonrpc":"2.0","id":1,"method":"hello","params":{"version":1,"token":"<token from discovery.json>"}}
```

| Method | Parameters |
| --- | --- |
| `providers.list` | Empty. Reports whether each executable is installed and runnable and whether the provider has a sign-in flow. |
| `provider.details` | `provider`. Returns supported modes and a model catalog with effort, speed, and permission choices. The first speed, permission, and mode are the defaults. Discovery sends no user prompt. |
| `provider.usage.watch` | `provider`, `enabled`. A visible meter watches account usage and receives `provider.usage.changed` notifications with `{ provider, windows }`. Disabling the watch or disconnecting releases it. |
| `provider.auth` | `provider` and `action` (`status`, `start`, `cancel`, or `code`). Authenticated clients receive `provider.auth.changed` on status changes. Poll `status` while `signing_in`. Send a verification `code` only when `acceptsCode` is reported. |
| `provider.commands` | `sessionId` or `provider` and absolute `cwd`. Lists provider commands without submitting a turn. Entries marked `requiresSession` need a prior conversation. |
| `sessions.list` | Optional `limit` (1–200) and exclusive `before` with the last summary's `createdAt` and `id`. Returns summaries newest first. Continue until the page is empty. Pass a limit for catalogs that exceed one response. |
| `session.configure` | `sessionId` and a `settings` patch with the same optional controls as creation. Publishes `session.settings` to subscribers. Each turn uses the settings in effect when admitted. |
| `session.create` | `provider`, absolute `cwd`, optional client-assigned `sessionId` for idempotent creation, and optional `model`, `effort`, `permissions`, `speed`, and `agentMode`. |
| `session.subscribe` | `sessionId`. Returns a snapshot and starts live `session.event` notifications. |
| `session.unsubscribe` | `sessionId`. |
| `session.history` | `sessionId`, optional `before` sequence and `limit`. Continue with the returned `historyBefore` cursor. |
| `session.send` | `sessionId`, unique `clientMessageId`, and `text`. Set optional `literal: true` to pass leading slash syntax as prompt text. Returns a `turnId` when the daemon accepts the prompt. Reuse the same ID and payload to recover a lost receipt. |
| `session.command` | `sessionId`, unique `clientMessageId`, `commandId` from the provider catalog, and `args` (empty if omitted in the composer). Uses the same single-active-turn and receipt rules as `session.send`. |
| `session.interrupt` | `sessionId`, `turnId`. Returns whether the daemon accepted the interrupt. Watch for terminal status. If the turn does not settle within five seconds, the daemon attempts to retire its provider runtime. |
| `session.respond` | `sessionId`, `requestId`, and `response` of `{ "choice": "..." }`, `{ "answers": { "question-id": ["..."] } }`, or `{ "cancel": true }`. |
| `session.close` | `sessionId`. Stops the runtime and keeps the saved conversation. |
| `session.reopen` | `sessionId`. Makes a closed session eligible for another prompt. |

Session snapshots include recent history, partial text, and pending requests. Use the snapshot's `sequence` as the cursor for subsequent live notifications. Identify an assistant item by its `turnId` and `itemId`. Use the item's `startSequence` and `startedAt` to place partial and completed messages in the timeline. On the first live delta, its `sequence` and `at` give that position. An assistant completion replaces the partial text with the final text. Resubscribe on reconnect and reset the live cursor when the daemon's `instanceId` changes.

A terminal `session.status` event carries the settled turn ID and outcome. A failed turn may also include a typed `errorCode` for recovery in the client. The daemon commits any remaining partial messages, unfinished foreground tool states, and the terminal status in one transaction. If storage is temporarily busy, `turn.settlementPending` and the snapshot's `settlementPending` indicate that the turn still holds the session. The daemon retries briefly, and another prompt or close can retry the same settlement. Crash recovery marks unfinished turns interrupted and leaves resubmission to the client. If assistant text reaches the per-turn limit, the daemon emits one durable `turn.outputTruncated` event and reports `outputTruncated` in the active snapshot.

The daemon polls account usage over HTTPS every five minutes while at least one window watches that provider. Watches share a snapshot. A running agent can update a single quota window immediately. Quota polling is independent of model discovery and authentication checks. Claude reads its native subscription login (including macOS Keychain), and Codex reads the ChatGPT login in its active home's `auth.json`. Credential stores unavailable to the reader can still receive live updates. These readers follow Paseo’s [Claude](https://github.com/getpaseo/paseo/blob/cfd4efe2891f8756d1fd422432159ae13c9040d6/plugins/claude-usage-source/server/usage.ts) and [Codex](https://github.com/getpaseo/paseo/blob/cfd4efe2891f8756d1fd422432159ae13c9040d6/plugins/codex-usage-source/server/usage.ts) usage sources.

A new prompt resumes the provider's saved conversation by ID. After five minutes of inactivity, the daemon can release an idle provider process once the provider confirms that work has settled. Sessions with live background work or an uncertain provider state keep their runtime. Codex Stop also waits for cleanup of background terminals owned by the interrupted turn. If the adapter cannot confirm cleanup, the daemon attempts to retire the runtime before admitting another prompt.

Claude and Codex keep control over their configured sandbox and permission policies. unimux surfaces tool approvals and structured questions from both. An approval can carry the native tool's `itemId`. Claude presents the full JSON input. Codex presents the command and directory, the network destination, or the proposed file patch. The daemon cancels actions it cannot describe within the request size limit, including specialized Codex terminal-input and MCP elicitation requests.

## Implementation references

The [daemon plan](docs/daemon-plan.md) records requirements, commit boundaries, and the source references. [Paseo](https://github.com/getpaseo/paseo) informed the provider interface and transport design. [T3 Code](https://github.com/pingdotgg/t3code) informed the reconnect and restart behavior. [OpenAI's App Server](https://learn.chatgpt.com/docs/app-server) and [Anthropic's Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) define the provider protocols. Run `node scripts/generate-codex-types.mjs` with a supported Codex binary to refresh the checked-in subset of generated types.
