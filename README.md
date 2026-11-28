# unimux

unimux runs Claude Code and Codex behind a local WebSocket API. The daemon owns agent processes and saved sessions. A client can connect, disconnect, and return while a run continues.

## Run

Use Node 24.15 or later and pnpm 11.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Install the native Codex executable and authenticate with `codex login`. Claude Code is bundled through the Claude Agent SDK. If Claude Code is signed out, run `pnpm claude:login` after building to open Anthropic's sign-in flow. unimux leaves provider credentials with the provider executable.

Run `pnpm smoke codex` or `pnpm smoke claude` in a second terminal to check a live turn. Each check sends a short prompt to the selected provider and uses its normal account or API billing. `pnpm test` exercises both adapters, the bundled Claude Code executable against a loopback fixture, and daemon crash recovery without a provider account. `pnpm bench` measures forwarding for ten simulated concurrent sessions.

| Environment variable | Use |
| --- | --- |
| `UNIMUX_DATA_DIR` | Private per-user directory for SQLite and discovery. Defaults to `%LOCALAPPDATA%\unimux` on Windows or `$XDG_STATE_HOME/unimux` on Unix, with `~/.local/state/unimux` as the Unix fallback. |
| `UNIMUX_PORT` | Optional loopback port. The default of `0` selects a free port. |
| `UNIMUX_ORIGIN` | Optional exact browser origin. Requests that carry an Origin header require a match. |
| `UNIMUX_CODEX_PATH` | Override the Codex executable found on PATH. Use the native executable on Windows. |
| `UNIMUX_CLAUDE_PATH` | Absolute path to an alternative Claude Code executable. |

## WebSocket API

Read `discovery.json` in the data directory as the current user. It contains the loopback URL, protocol version, and per-process daemon token. Send one JSON-RPC 2.0 object per text frame. Authenticate with the first request.

```json
{"jsonrpc":"2.0","id":1,"method":"hello","params":{"version":1,"token":"<token from discovery.json>"}}
```

| Method | Parameters |
| --- | --- |
| `providers.list` | Empty. Reports whether each executable is installed and runnable. |
| `sessions.list` | Empty. Returns session summaries. |
| `session.create` | `provider` (`claude` or `codex`), absolute `cwd`, optional `model`. |
| `session.subscribe` | `sessionId`. Returns a snapshot and starts live `session.event` notifications. |
| `session.unsubscribe` | `sessionId`. |
| `session.history` | `sessionId`, optional `before` sequence and `limit`. Continue with the returned `historyBefore` cursor. |
| `session.send` | `sessionId`, unique `clientMessageId`, and `text`. Returns a `turnId` when the daemon accepts the prompt. Each session accepts one active turn at a time. Reuse the same ID and text to recover a lost receipt. |
| `session.interrupt` | `sessionId`, `turnId`. Returns whether the daemon accepted the interrupt. Watch for terminal status. If the turn does not settle within five seconds, the daemon attempts to retire its provider runtime. |
| `session.respond` | `sessionId`, `requestId`, and `response` of `{ "choice": "..." }`, `{ "answers": { "question-id": ["..."] } }`, or `{ "cancel": true }`. |
| `session.close` | `sessionId`. Stops the runtime and keeps the saved conversation. |
| `session.reopen` | `sessionId`. Makes a closed session eligible for another prompt. |

Session snapshots include recent history, partial text, and pending requests. Live notifications carry a per-session sequence after the snapshot boundary. Treat an assistant completion as final text for its item ID. A terminal `session.status` event carries the settled turn ID and outcome. Unfinished foreground tools get a terminal status on failure, interruption, or crash recovery. If assistant text reaches the per-turn limit, the daemon emits one durable `turn.outputTruncated` event. A snapshot of the active turn also reports `outputTruncated`. Resubscribe on reconnect. A new daemon instance has a fresh `instanceId` and can discard unfinished text deltas from before a crash. A new prompt resumes the provider's saved conversation by ID. After five minutes of inactivity, the daemon can release an idle provider process once the provider confirms that work has settled. Sessions with live background work or an uncertain provider state keep their runtime.

Claude and Codex keep control over their configured sandbox and permission policies. unimux surfaces tool approvals and structured questions from both. Claude approval details carry the full JSON input. An approval that exceeds the request size limit is declined. Specialized Codex requests such as MCP form and URL flows are cancelled until the protocol can represent them.

## Implementation references

The [daemon plan](docs/daemon-plan.md) records requirements, commit boundaries, and the source references. [Paseo](https://github.com/getpaseo/paseo) informed the provider interface and transport design. [T3 Code](https://github.com/pingdotgg/t3code) informed the reconnect and restart behavior. [OpenAI's App Server](https://learn.chatgpt.com/docs/app-server) and [Anthropic's Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) define the provider protocols. Run `node scripts/generate-codex-types.mjs` with a supported Codex binary to refresh the checked-in subset of generated types.
