# Daemon v1

The unimux daemon runs Claude Code and Codex locally across platforms. Clients connect through a versioned WebSocket API. The daemon launches and owns sessions initiated through unimux. It can reopen their saved conversations after a restart.

## Acceptance criteria

- Run on Node 24 with TypeScript and pnpm. Resolve native provider executables and per-user state on the host platform. Start one daemon per data directory. Agents launch on demand, and provider availability is independent.
- Bind to loopback. Authenticate clients with a per-process secret from a per-user discovery file before accepting requests. Validate message schemas and bound remote input and socket buffering.
- List providers and sessions. Create a session in an existing absolute directory. Subscribe to a sequenced snapshot and live events. Submit text, interrupt the active turn, answer approvals and questions, and close or reopen a session.
- Run different sessions concurrently, with one active turn per session. A repeated prompt ID returns the original turn receipt. Disconnected clients can reconnect to active work and see pending requests. A provider exit settles the turn. A daemon restart preserves completed history, marks unfinished work interrupted, and resumes on demand without replaying a prompt.
- Claude uses the official TypeScript Agent SDK and native Claude Code authentication. Codex uses App Server JSON-RPC over stdin/stdout. Each adapter owns its process/protocol and publishes the same small set of events. A provider can implement the adapter interface and register itself without a change to the session manager or the wire protocol.
- Keep the daemon below 100 MiB idle working set on the development machine as an initial target, measure provider processes separately, and measure forwarding with ten simulated concurrent sessions. Verify both providers through the WebSocket boundary with deterministic protocol fixtures and smoke-test real binaries where authenticated.

The protocol uses JSON-RPC with Zod validation and the `ws` transport. SQLite stores session summaries, durable timeline entries, and prompt receipts. Text deltas stream immediately. Final text and tool items persist for history. Reconnects start from a new snapshot and receive later events on the same socket. Provider model context remains in the provider's native saved conversation.

The first version covers a daemon and its protocol. A UI, terminal emulation, remote access, and Git workspace management are later work.

## References

- [Paseo provider interface and data flow](https://github.com/getpaseo/paseo/blob/main/docs/architecture.md#agent-providers) and [agent lifecycle](https://github.com/getpaseo/paseo/blob/main/docs/agent-lifecycle.md) guide the adapter interface and separation between saved sessions and running processes.
- [T3 Code's architecture](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md) and [connection runtime](https://github.com/pingdotgg/t3code/blob/main/docs/internals/connection-runtime.md) guide subscription ordering and interruption on recovery.
- [Paseo's Codex transport](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/codex/app-server-transport.ts) and [OpenAI's App Server protocol](https://learn.chatgpt.com/docs/app-server) guide the bidirectional pipe and response routing.
- [Paseo's Claude launcher](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/claude/query.ts), [T3 Code's executable resolution fix](https://github.com/pingdotgg/t3code/pull/15021), and [Anthropic's Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) guide provider executable discovery, streaming, and permission handling.

## Planned commits

1. `docs: define daemon v1 requirements and implementation plan`
2. `feat: add local websocket daemon and durable sessions`
3. `feat: integrate Codex App Server`
4. `feat: integrate the Claude Agent SDK`
5. `test: verify daemon recovery and WebSocket integration`

The foundation is accepted against a fake provider. Each adapter is accepted against its real transport contract. The last commit covers the cross-provider WebSocket flow, load probe, and operator instructions.

## Runtime safeguards

- Present the full approval payload or decline the request when it exceeds the transport bound. [Paseo's Claude approval handling](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/claude/agent.ts)
- Retire the exact runtime when Stop fails to reach a terminal event. Persist unfinished tool statuses with the failed or interrupted turn, including after a daemon crash. [T3 Code's provider lifecycle](https://github.com/pingdotgg/t3code/blob/main/docs/internals/03_providers.md)
- Opt out of cumulative Codex diff notifications. Keep the assistant output bound visible in the timeline and active snapshot. [T3 Code's Codex adapter](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)
- Release a resumable idle runtime only after a positive provider check. Check all loaded Codex threads for active work and background terminals, and protect active goals. Check Claude's background roster, notification delivery, and session schedules. Revalidate lifecycle state after the check and wait for release before resuming the native session. [Paseo's idle lifecycle](https://github.com/getpaseo/paseo/blob/main/docs/agent-lifecycle.md) · [Paseo's Claude runtime safety](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/claude/runtime-safety.ts)

## Architecture review

`main.ts` loads local configuration and registers the providers. `daemon.ts` owns the storage lock, discovery file, and shutdown order. The WebSocket transport authenticates local clients, validates input, and delivers snapshots and subsequent events. The session manager admits one foreground turn per session, serializes runtime replacement, and owns the durable application timeline. The provider adapters own native conversation handles, process protocols, and the evidence that a native event belongs to a foreground turn.

The original failures came from using a locally active turn as proof of native ownership, using provider completion as proof of process and database completion, and using the live event cursor as the position of a streamed item. The implementation keeps the current process-per-loaded-session model and the existing provider interface. It establishes the following contracts at the boundaries.

| Boundary | Contract |
| --- | --- |
| Claude SDK | Submit each prompt with a UUID. Claim the foreground stream after matching native lifecycle or reply data. Let an observed autonomous turn finish before sending the next foreground prompt. Ambiguous results cannot complete the foreground prompt. An unsent prompt can be stopped locally. A native prompt whose cancellation cannot be confirmed triggers retirement. [Paseo's Claude ownership handling](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/claude/agent.ts#L4599-L4635) |
| Codex App Server | Bind the turn to the `turn/start` result and route bounded early notifications by native turn ID. Match approval callbacks to their native item or require complete operation details in the request. For Stop, wait for the turn result and process-level cleanup of the terminals owned by that turn. Reuse the runtime after confirmed cleanup. [Codex App Server](https://learn.chatgpt.com/docs/app-server#approvals) · [T3 Code approval mapping](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L215-L245) · [Paseo terminal cleanup](https://github.com/getpaseo/paseo/blob/main/packages/server/src/server/agent/providers/codex-app-server-agent.ts#L5438-L5503) |
| SQLite | Commit a prompt and its receipt before running it. Commit the remaining assistant items, any synthetic terminal tool states, and the terminal status before releasing ownership. Retry busy settlement writes asynchronously. Keep approvals and their visibility independent of database writes so cancellation can always settle them. [SQLite transaction behavior](https://www.sqlite.org/lang_transaction.html) |
| WebSocket | Use the snapshot cursor to resume live delivery. The first delta's sequence and timestamp order an assistant item through reconnect, completion, and history. Older stored items already use the opening position and are normalized on read. Catalog pages bound each response and use an exclusive creation-time and ID cursor. |

The application transcript covers turns submitted through unimux. Autonomous provider work can change the native conversation, and the adapters track its lifecycle to protect foreground attribution and idle release. A future client that displays autonomous turns will need explicit turn provenance and its own admission rules. The protocol remains loopback-only and relies on the local user's control of the configured data directory.
