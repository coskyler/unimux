# unimux

unimux is a local-first desktop manager for Claude Code and Codex sessions.
Workspaces organize split panes, and a pane can hold multiple tabs with one
visible at a time. The UI currently displays placeholder tabs. The daemon
manages sessions started through unimux and can resume saved conversations.

Read the relevant scoped `AGENTS.md` when working in a package.

## Collaboration

- Verify requirements, intent, and system behavior against available evidence.
  Clarify unresolved ambiguity before acting on it.
- Form an independent recommendation grounded in the code, requirements, and
  evidence when discussing approaches or resolving ambiguity.
- Evaluate the user's suggestions critically. If a premise appears incorrect
  or another approach is better supported, explain the disagreement and tradeoffs.
- Maintain a well-supported recommendation when challenged. Revise it when
  evidence, requirements, or constraints change, and be explicit when the
  evidence does not establish a clear preference.

## Architecture

- [UI](packages/ui/AGENTS.md) is a React and TypeScript client with a Tauri
  window on Windows and macOS. Dockview manages pane and tab layout. The UI
  persists workspace layout locally and has yet to connect to the daemon.
- [Daemon](packages/daemon/src/daemon.ts) is a Node and TypeScript process that
  owns provider runtimes and session state. The [session manager](packages/daemon/src/sessions/manager.ts)
  owns turn admission, permissions, interrupts, and recovery. SQLite stores
  the application transcript and prompt receipts.
- [Providers](packages/daemon/src/providers/types.ts) implement a common
  adapter interface. Claude uses the Agent SDK and Codex uses App Server
  over stdio. Adapters manage process and native conversation lifecycles
  and translate provider events into shared types.
- [Protocol](packages/protocol/src/index.ts) defines the shared WebSocket
  schemas and event types. The [README](README.md#websocket-api) describes the
  client contract. The daemon binds to loopback and publishes discovery
  information locally. The first request is an authenticated `hello`.
  Clients resubscribe from a fresh snapshot after reconnecting, track events
  by sequence, and reset their live cursor when the daemon instance changes.
  A send retry uses the same client message ID and prompt text.

## Repository conventions

- Use the pnpm version pinned in `package.json` and commit lockfile updates
  with dependency changes.
- Use Conventional Commits with a scope where helpful. Keep PR descriptions
  concise with the problem, resulting behavior, and relevant validation.
- Use Playwright for browser automation. Find setup and check commands in
  the [root README](README.md).

## Documentation and comments

- Keep setup, configuration references, and check commands in the root README.
  Use `AGENTS.md` for lasting context and instructions at the narrowest
  applicable scope. Avoid per-folder READMEs and repeating wider guidance.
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
