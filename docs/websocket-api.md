# WebSocket API

## Connect

A provider identifies an integration. A login identifies one account profile. Use the opaque `loginId` from `logins.list` for account operations. A session keeps its original login for its lifetime. Only logins with both `providerEnabled` and `enabled` can create new sessions.

Read `discovery.json` from the daemon’s data directory as the current user. The directory is under `$XDG_STATE_HOME` (default `~/.local/state`) on macOS and Linux, or `%LOCALAPPDATA%` on Windows. The official build uses the `app.unimux.release` subdirectory. Development uses `unimux` unless `UNIMUX_DATA_DIR` overrides it.

Connect to the loopback URL in the file. Send a JSON-RPC 2.0 `hello` as the first request, using the client’s supported protocol version and the per-process token from discovery.

```json
{"jsonrpc":"2.0","id":1,"method":"hello","params":{"version":19,"token":"<token from discovery.json>"}}
```

Small requests fit in one text frame. For larger messages, use the shared [frame encoder and reassembler](../packages/daemon-protocol/src/frames.ts). The [protocol package](../packages/daemon-protocol/src/index.ts) defines the wire types.

To open a peer channel, send the same authenticated loopback `hello` with an additional `hostId` from `hosts.list`. Each socket stays bound to that host. The reply identifies the target's `hostId`, `instanceId` and version. The local daemon opens a dedicated WebSocket to the verified peer. It forwards bounded frames and streams signed media through its own loopback HTTP origin.

### Tailscale access

The daemon runs an embedded Tailscale device when enabled. Only the device listens for incoming tailnet connections. A peer must be an untagged device of the same user in the current Tailscale network map and pass a WhoIs check. Browser origins are rejected. The authenticated network endpoint exposes `GET /host` with the persistent daemon ID, protocol version and home directory. The daemon ID belongs to its data directory. The `instanceId` changes on every process start.

A live advertisement replaces an offline record with the same ID after device re-enrollment. If multiple live devices claim one ID, the catalog reports an issue and closes affected routes until the conflict clears.

For a direct Tailscale WebSocket connection to `/rpc`, the first request is `hello` with `{version, hostId}`. The desktop transport supplies an optional `mediaPort` for loopback media URL generation. The expected ID must match the advertised daemon and the protocol versions must match exactly. The loopback token stays on the local machine. Both transports use the same message framing.

The remote surface includes desktop registration and replies, account and model discovery for existing logins, sessions and interactions, connection inspections, directory browsing, uploads, signed media and scoped Git reads. Host settings, account management, provider sign-in, usage, path-based attachment staging and update shutdown are local. Remote clients use `attachment.upload` to transfer files from their own devices. Peer `session.send` requests treat a leading slash as literal text. Use `session.command` for catalog commands. Adapter-declared account commands stay on the host.

## Methods

| Method | Parameters |
| --- | --- |
| `hosts.list`, `hosts.refresh` | Local only. Returns the local host identity, whether integration is permitted (`available`), `enabled`, `sharing`, listener state (`listening`) and the peer list. While enabled, `connection` is `connecting`, `signIn`, `approval`, `restricted` or `connected`. A restricted device must sign out and enroll as an untagged personal device. The optional `account` names the signed-in account. Optional `issue` describes discovery or configuration errors. Optional `sharingIssue` reports listener or login startup failures. Refresh checks Tailscale and peer endpoints only while enabled. A previously discovered offline peer can remain listed. Use only online hosts with an exact version match. Read again after `hosts.changed`. |
| `hosts.update` | Local only. Set one boolean per request. `enabled` opts into Tailscale (default off). Disabling cancels discovery and closes incoming and outgoing connections. `sharing` controls incoming access only (default off). A new grant requires a signed-in device. The grant survives disabling Tailscale and only applies to that same account and device. Returns the updated catalog. |
| `hosts.signIn` | Local only. With Tailscale enabled, request an interactive sign-in link as `{url}`. Open it only at the user’s request. The URL is private and absent from catalogs. Observe `hosts.changed` to follow sign-in and device approval. |
| `hosts.signOut` | Local only. Disconnect, turn off Tailscale, clear the sharing grant, log out the embedded device and remove its local credentials. Returns the updated catalog. |
| `directory.list` | Optional absolute `path`, defaulting to the daemon user's home. Returns `path`, optional `parent`, and sorted `directories` with names and absolute paths. On Windows a null path denotes the drive list. |
| `cli.help` | Optional caller `sessionId` and command `prefix`. Returns help for commands available in that context. |
| `desktop.identify`, `desktop.tree` | Local only. Caller `sessionId` for identify, optional for tree. Tree also takes `all`. The desktop reports workspace-qualified pane handles, ordered split geometry and matching tabs. |
| `desktop.open` | Local only. A `launch: { kind: "source", options }` object, `placement`, optional explicit `pane` and optional `sessionId`. Returns the opened window, workspace, pane and tab IDs. |
| `desktop.host`, `desktop.reply` | Webviews register with `enabled` on each connection, receive `desktop.request` notifications and return the correlated result. Peer webviews only receive requests for subscribed sessions. They report the open workspace containing a matching tab. A remote open includes the caller tab, session and original pane (defaults to the target pane). Recheck the caller before applying placement. |
| `git.resolve` | Absolute `cwd` with optional `ref` or `diff: {from, to}`. Resolves revision expressions to commit IDs. Each diff endpoint is `{ref}`, `workingTree`, `index`, or `emptyTree`. |
| `git.open`, `git.close` | Open a resolved target and receive a connection-scoped `handle`. Live targets emit `git.changed` with that handle. Close it when the tab is hidden. Disconnect releases all handles. |
| `git.directory`, `git.changes` | Read the children of one directory (optional relative `path`) or the scoped comparison’s changed paths and line counts. Both take a `handle`. |
| `git.file` | Read the selected relative `path` on a handle, supplying `previousPath` for renamed patches. |
| `git.export` | Peer only. Request a transfer ticket for `handle`, `path` and optional `side` (`from` or `to` in a comparison). A single authenticated `GET /source/<ticket>` by the requesting device can redeem it within one minute while the handle is live. |
| `git.external` | Local only. Open the file on this desktop. Pass a local handle, path and optional side or a remote `hostId`, `ticket` and `path` to stream a temporary copy under the original filename. |
| `providers.update` | `providerId`, `enabled`. A master switch for new conversations. Individual login settings survive disabling a provider. |
| `logins.list` | Empty. Returns login IDs, provider IDs and names, effective display names, optional icon and account, kind, availability, command actions and both enable flags. Re-read after `logins.changed` or reconnect. Retired rows identify saved history only. |
| `logins.create`, `logins.update` | Supply `providerId` to create a managed login or `loginId` to update. Optional `name`, `icon` (base64 SVG data URL beginning with `data:image/svg+xml;base64,`), `enabled`. Null clears a display override. Creation returns the new login ID. |
| `logins.remove`, `logins.signOut` | `loginId`. Requires idle sessions and closed connection inspections. Removal retires a managed login and retains readable history and local profile files. Sign-out operates on the native account and preserves the login binding. |
| `providers.list` | Empty. Reports whether each executable is installed and runnable, whether the provider has a sign-in flow, and its opted-in app command actions. |
| `login.titleModel` | `loginId`. Returns its title model and available choices. Supply `model` to select an advertised model for future naming requests. |
| `login.details` | `loginId`. Optional absolute `cwd`. Returns provider capabilities and a model catalog with typed option descriptors, native defaults, choice descriptions, and live-change support. An option’s optional `command` is its preferred local slash name without the leading slash. The client allocates collision-free spellings and applies the same control as a click. Discovery sends no user prompt. |
| `login.usage.watch` | `loginId`, `enabled`. A visible meter watches account usage and receives `login.usage.changed` notifications with `{ loginId, windows, resets?, issue?, retryAt?, refreshing? }`. Each window has a stable `id` within its bucket, a provider-supplied `label`, compact `shortLabel` and numeric display `order`. Windows without a bucket apply to the account. Named buckets report independent allowances. Omitted `resets` means availability is unknown, while `[]` confirms none. Each row has a snapshot-specific `id`, `count` and provider-supplied plain text `label` and `description`. An ISO `expiresAt` is the expiration, or the earliest known one if `earliestOnly` is set. Null means no expiry and omission means unknown. A provider-supplied `blockedReason` prevents redemption, with optional ISO `availableAt` for the next check. An issue marks retained windows as last known. Disabling the watch or disconnecting releases it. |
| `login.usage.refresh` | `loginId`. Shares a pending read across windows and respects the provider’s retry time (milliseconds since epoch). Watchers receive the result. |
| `login.usage.reset` | `loginId`, `offer`. After user confirmation, submit the current opaque reset ID from `resets`. The daemon withdraws all offers before redemption and refreshes usage afterward. Returns `reset`, `nothingToReset`, `noCredit` or `alreadyRedeemed`. Never retry an unconfirmed redemption automatically. |
| `login.auth` | `loginId` and `action` (`status`, `start`, `cancel`, or `code`). Authenticated clients receive `login.auth.changed` on status changes. Starting sign-in requires idle sessions and closed connection inspections. Poll `status` while `signing_in`. Send a verification `code` only when `acceptsCode` is reported. |
| `login.commands` | `sessionId` or `loginId` and absolute `cwd`. Lists native commands and skills without submitting a turn; the adapter's explicit app overrides are excluded. Entries marked `requiresSession` need a prior conversation. |
| `sessions.list` | Optional `limit` (1–200) and exclusive `before` with the last summary's `createdAt` and `id`. Returns summaries newest first. Continue until the page is empty. Pass a limit to read a bounded page of any catalog. |
| `session.configure` | `sessionId` and a `settings` patch with the same optional controls as creation. Publishes `session.settings` to subscribers. Each turn captures the settings in effect when admitted; supported live changes are reported by the active runtime. |
| `session.create` | `loginId`, absolute `cwd`, optional client-assigned `sessionId` for idempotent creation, and optional `model` and `options` (a map of option IDs to choice IDs or booleans). |
| `session.telemetry.watch` | `sessionId`, `enabled`. Enabling returns a telemetry snapshot and starts `session.telemetry.changed` notifications with `{ sessionId, state }`. Disabling or disconnecting releases the watch. Watches never start or retain a native runtime. |
| `connections.open` | `sessionId` or `loginId` and absolute `cwd`. Returns a socket-scoped inspection handle. |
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
| `attachment.url` | `file`, optional `sessionId`. Returns a signed, range-readable local URL for an image or video attachment in a conversation or staged draft. Preview support depends on the webview decoder. Append `?download` to retrieve the original file. |
| `html.preview.url` | No parameters. Returns the loopback URL for an isolated HTML widget document. |
| `session.file.url` | `sessionId`, `source`. Returns a signed, range-readable URL and MIME type for a readable local file. Relative paths resolve from the conversation directory. |
| `session.respond` | `sessionId`, `requestId`, and `response` of `{ "choice": "..." }`, `{ "answers": { "question-id": ["..."] } }`, `{ "form": { "field": "value" } }`, or `{ "cancel": true }`. Message-mode question answers may include staged `attachments` when supported. A form response can include `scope: "session"` or `"always"` only when the native request explicitly advertises that scope. |
| `session.close` | `sessionId`. Stops the runtime and keeps the saved conversation. |
| `session.reopen` | `sessionId`. Makes a closed session eligible for another prompt. |

## Session lifecycle

- **Subscribe and reconnect.** Start with the snapshot returned by `session.subscribe`, then apply `session.event` notifications in sequence. Resubscribe after each disconnect. Reset the live cursor when the daemon’s `instanceId` changes.
- **Merge history.** Each item has a stable ID and initial sequence. Paginate by sequence, merge by ID, and keep the newest revision. A snapshot includes active items and outstanding interactions even when they fall outside its history page. Large item bodies are readable by revision.
- **Response retries.** A provider can restart an unfinished answer in the same turn. The original `message.assistant` retains its text and position with `interrupted: true` and `superseded: true`. The new attempt has a separate item ID. A later delta or full completion for the original ID clears both flags. This does not settle the turn or require resending the prompt.
- **Retry a send.** Reuse the original session ID, client message ID, and payload after a lost receipt. A returned turn ID confirms admission. For steering, `message.delivery` tracks native delivery separately. Only a provider echo confirms application. An uncertain steer must not be replayed automatically.
- **Track work.** Read `workState` from the subscription snapshot and replace it whenever an event supplies it. Count a session once while it is `working`, including automatic queue handoffs, overlapping turns, subagents, workflows, awaited terminals and pending background reports. Open requests take precedence (`waiting`). Detached terminals alone leave the session `idle`. Use the foreground session status for prompt and turn controls.
- **Track completion.** A terminal `session.status` carries the turn ID and outcome. While `turn.settlementPending` is set, the turn still holds the session. Only completed or failed outcomes without `overlapping` or `completionDeferred` qualify for completion notices. A `conversation.item` revision can release a deferred outcome without starting another turn. Its revision is the notice sequence and its original timeline position stays fixed. Snapshots supply the latest eligible result in `latestFinishedTurn`. Crash recovery marks unfinished turns interrupted.
- **Maintain the queue.** Each `queue.changed` replaces the previous queue. Stop, failure, and daemon restart leave queued follow-ups held until explicitly started or withdrawn.
- **Answer interactions.** Send only a choice or scope advertised by the provider. Disconnecting a view leaves the request pending. Live provider callbacks expire on daemon restart. Message-mode questions survive and accept an explicit answer after reconnect.
