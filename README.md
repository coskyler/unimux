![unimux](docs/media/banner.png)

<p align="center">
  unimux is an opinionated desktop workspace for running agents in split panes. A minimal UI keeps every agent in reach, shows which ones need attention, and lets them bring their work into view. Agent responses support rich rendering with interactive HTML, LaTeX equations, and Mermaid diagrams, for the human reading along.
</p>

<p align="center">
  <strong><a href="https://github.com/coskyler/unimux/releases/latest">Download for macOS and Windows</a></strong> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#iphone">iPhone</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#development">Development</a>
</p>

[![Seven-pane unimux workspace with six Claude and Codex conversations and a source diff for an offline map update](docs/media/workspace.png)](docs/media/workspace.png)

## Getting started

1. Install the macOS disk image (Apple silicon) or Windows installer (x64) from the [latest release](https://github.com/coskyler/unimux/releases/latest).
2. Install [Claude Code](https://code.claude.com/docs/en/setup) or the [Codex CLI](https://github.com/openai/codex) on the host that runs your sessions. Create a workspace and sign in from the app.
3. Pick a model and project folder, then send your first message. Drag a second tab to a pane edge to work side by side.

Open the folder picker with the folder button or `/folder`. Press **←** to go up, **→** to open the highlighted folder, or **Enter** to select it and close the picker. Type to search. While searching, **←** and **→** move the text cursor.

### Multiple logins

Open **Settings → Providers** and expand a provider to add a login or sign in. Click a login name to rename it, or its icon to upload an SVG. Icons inherit the theme color. The default login shares the native CLI configuration. Signing out of that login also signs out the CLI. Added logins use separate native profiles under the daemon’s data directory, with their own account and settings.

Each enabled local login has a usage meter and a model group. Turning off a provider hides all its logins while preserving their individual switches. Disabling a login prevents new conversations. Existing chats stay bound to their original login, even after a restart. Sign back in with the same account to continue. To use another account, add a login and start a new chat.

Removing a managed login leaves its chats readable and retains the native profile files. Sign out first if you want to disconnect the account. Finish active and queued work and close Connections before changing sign-in.

### Remote hosts

**Use Tailscale** and **Allow remote access** are both off by default. While Tailscale integration is off, unimux never calls Tailscale, discovers peers or listens for remote connections. Switching it off disconnects both directions and remembers your incoming access preference.

In matching versions of unimux, open **Settings → Hosts**, turn on **Use Tailscale** and click **Sign in**. Sign in with the same personal Tailscale account on each machine. Approve the device if your tailnet requires it. Each profile joins as its own device without installing Tailscale or changing your system VPN.

Enable **Allow remote access** only where your other devices should be able to run agents and access files. Hosts appear automatically. Use **Refresh** to check immediately. **Sign out** disconnects the embedded device and clears its credentials and incoming access grant. If you lose a device, remove it in the [Tailscale admin console](https://login.tailscale.com/admin/machines).

When another host is available, choose it to the left of the folder button before starting a chat. The picker uses [Tailscale machine names](https://tailscale.com/docs/features/magicdns) when available. The folder picker browses that machine, attachments upload there and `/resume` searches its chats by title, folder, login or model. Recent chats appear first across all folders. New tabs inherit the host. An attached file, pending send or existing session locks the host. Offline sessions reconnect to the same host when it returns. Workspaces stay on this desktop. Manage logins and check usage on the machine running each provider.

Use untagged devices on the same personal account. Tailnet policies must permit TCP port 46897 between the embedded devices. Development builds use 46898. These ports are internal to the tailnet. [Tailscale encrypts the traffic](https://tailscale.com/docs/concepts/tailscale-encryption) over direct connections or a fallback relay. Unimux runs no relay or pairing service.

The embedded device stores its encrypted identity under `tailnet/` in the daemon data directory. Its key lives in macOS Keychain or Windows Credential Manager. Keep the profile private and enroll other devices separately.

Once the installed macOS or Windows app starts sharing, it registers its background daemon to start at user login. You can close the desktop app and keep using that host. Turning off either switch removes its login entry. Development builds skip login registration.

### iPhone

The portrait iPhone app requires iOS 18 or later. In **Settings**, turn on **Use Tailscale** and sign in with the same account as the [remote host](#remote-hosts). The phone joins as a separate device without a system VPN.

You can install both apps on one iPhone. Each keeps its own Keychain entry, Tailscale device, settings and drafts. Sign in separately in each app.

| iPhone app | Hosts it discovers | Tailnet port | Build an unsigned IPA |
| --- | --- | --- | --- |
| Unimux | Installed desktop apps and headless hosts | 46897 | `pnpm --filter @unimux/mobile ios ipa` |
| Unimux Dev | Development daemons | 46898 | `pnpm --filter @unimux/mobile ios ipa dev` |

Choose a computer under **unimux** to see its chats. Tap the magnifying glass to search. The list updates as work changes. When networks change, the app reconnects to the same host and catches up on messages. You can keep drafting while offline. To retry discovery and refresh chats, pull down at the top of the list and release after the light tap. This also works when no hosts are visible.

The phone list and `/resume` show the same dots beside each timestamp. A pulsing dot means the agent is working. A blue dot marks an unread result or request. Viewing the chat on either device clears it in both lists. Desktop workspace notices stay separate.

Tap the compose icon to start a chat. The first row below the message contains attachments, host, folder and send controls. The second row contains the model and its settings. Tap the ellipsis for additional settings when available. Drag down over the composer to dismiss the keyboard. Swipe right across the chat to return to the list.

Choosing a setting keeps the keyboard open if you were typing. Tap the context meter to see usage details. Tap again or elsewhere to dismiss them. Hold a composer button to see its label and release without activating it.

Agents keep running on the host while the app is suspended. Returning reconnects and loads the latest conversation. Unsent drafts stay on the phone. Push notifications are unavailable.

To build for personal use, install the [development prerequisites](#development) on an Apple silicon Mac, including Rust via rustup and full Xcode with iOS support. Open Xcode once to complete setup. Install XcodeGen, libimobiledevice and CocoaPods with Homebrew, then build from the repository root.

```sh
brew install xcodegen libimobiledevice cocoapods
pnpm install --frozen-lockfile
pnpm --filter @unimux/mobile ios ipa
```

The builds write `Unimux.ipa` and `Unimux Dev.ipa` to `packages/mobile/build/`. Follow [AltStore Classic's Mac setup](https://faq.altstore.io/altstore-classic/how-to-install-altstore-macos), transfer the desired IPA to Files on your phone, then add it in **My Apps**. Free signing expires after seven days. Leave AltServer running on a reachable Mac and enable [background refresh](https://faq.altstore.io/altstore-classic/your-altstore). Check **My Apps** and refresh manually if needed. AltStore can only refresh apps installed through it.

### Headless hosts

On a machine without the desktop app, check out the matching release and install Node.js 24.15 or later, Go as specified in [go.mod](packages/tailnet/go.mod) and the pinned pnpm version. Sign in to the provider CLIs as the user who will run the daemon. From the repository root run `pnpm install --frozen-lockfile`, then `pnpm host start` for a foreground host. The headless profile uses its own `app.unimux.host` state directory and joins as an independent device on the release network.

On Linux with systemd, use `pnpm host install` in place of `pnpm host start` to start the user service now and at login. Keep the checkout in place. To run before login and after logout, [enable lingering](https://man7.org/linux/man-pages/man1/loginctl.1.html) for that user. After updating the checkout, run `pnpm install --frozen-lockfile`, `pnpm build` and `systemctl --user restart unimux-host.service`. Use `pnpm host uninstall` to stop and remove the service.

With the daemon running, use `pnpm host on` in a second terminal. Open the private sign-in link in your browser. The command waits for sign-in and any required device approval, then enables incoming access. Use `pnpm host status` to check discovery, `pnpm host off` to disconnect while keeping the identity, or `pnpm host logout` while enabled to sign out. Settings survive restarts.

Linux uses the Secret Service keyring when available at enrollment. On headless Linux without a keyring, the key is stored in an owner-only file under `tailnet/` (file mode `0600`, directory mode `0700`). Protect that directory like a private key. If an enrolled keyring becomes unavailable, unlock it for the service user to restore access.

## Architecture

- The **desktop app** owns workspaces and remembers each tab’s host. Tabs on the same host share an agent client within a window.
- The [iPhone app](packages/mobile) shares the [chat UI and client](packages/ui/src/chat.ts). Its embedded node uses a device-only Keychain key and only initiates connections. A loopback gateway carries WebSockets and signed media over verified streams.
- The [embedded Tailscale node](packages/tailnet) owns enrollment, device discovery, same-user identity checks and encrypted connections. A native helper runs only while the daemon has Tailscale enabled.
- The local daemon’s [host service](packages/daemon/src/hosts/service.ts) owns preferences, sharing grants, discovery of compatible hosts and routing. It forwards requests over verified streams and serves remote media through loopback.
- The **daemon on the selected host** runs Claude Code or Codex and owns the session history, files and Git reads. Sessions keep running when a tab closes or the desktop disconnects.
- The **workspace CLI** lets an agent inspect its workspace or open a diff beside its conversation. The agent’s daemon routes the request to the desktop displaying that session.

## Development

Install Node.js 24.15 or later, [Go](https://go.dev/dl/) at the version in [go.mod](packages/tailnet/go.mod) or later, the pnpm version pinned in [package.json](package.json), and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform. Start the local daemon from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

In a second terminal, run `pnpm ui:desktop` for the desktop app or `pnpm ui` for the browser preview. The development app has its own workspaces and conversations. To connect a second machine to this development build, run the same three daemon commands there and enable **Use Tailscale** on both devices. Turn on **Allow remote access** on the second machine. Once enabled, the development daemon can serve sessions without the UI. Reserve `pnpm host` for connections with installed builds.

<details>
<summary>Tests and configuration</summary>

| Check | Command |
| --- | --- |
| Daemon and providers | `pnpm test` |
| Isolated Tailscale network (optional) | `pnpm test:tailnet` |
| UI build and types | `pnpm --filter @unimux/ui build` |
| UI tests | `pnpm --filter @unimux/ui test` |
| Mobile build and types | `pnpm --filter @unimux/mobile build` |
| Mobile networking and WebKit | `pnpm --filter @unimux/mobile test:network` and `pnpm --filter @unimux/mobile test` |
| Build Unimux Dev or Unimux for the simulator | `pnpm --filter @unimux/mobile ios simulator` or `pnpm --filter @unimux/mobile ios simulator official` |
| Install and test both apps in a temporary iPhone simulator | `pnpm --filter @unimux/mobile ios test` |
| Seeded transcript drift and frame timing | `pnpm --filter @unimux/ui exec playwright test agent-window -g "cold transcript"` |
| Large transcript benchmark (after building daemon and UI) | `node packages/ui/scripts/bench-transcript.mjs` |
| Desktop shell | `cargo test --locked --manifest-path packages/ui/src-tauri/Cargo.toml` |

The daemon suite runs the same session scenarios locally and through a second daemon. The remote fixture substitutes verified TCP streams and device inventory. Both paths use real HTTP, WebSockets, provider fixtures and storage.

`pnpm test:tailnet` runs real embedded devices, a private Tailscale coordinator and a local DERP relay. It checks separate users, IPv4 and IPv6, re-enrollment, revocation, restart recovery and two-daemon session and media traffic with normal routing and forced relay. Tests use temporary identities and a test-only helper entry point. No account, second machine or VPN is required.

Before the first UI test run, install the browsers with `pnpm --filter @unimux/ui exec playwright install chromium webkit`.

Mobile tests run two isolated daemons with test providers on a private tailnet. WebKit drives the mobile frontend on port 1421. The native test requires an installed iPhone simulator runtime. It checks that each app discovers only its matching host, sends a message to the intended daemon, and retains its session across relaunch and sign-out in the other app. It also exercises the keyboard, file menu, backgrounding, swipe navigation and pull-to-refresh. Both suites drop replies on an open chat while keeping host discovery available, then check that the app recovers missed messages. Neither suite uses personal accounts.

Set `UNIMUX_DATA_DIR` to the same absolute path for the development daemon and desktop app to override their data location. Use `UNIMUX_PORT` for a fixed port or `UNIMUX_ORIGIN` for a browser origin. Set `UNIMUX_DISABLE_TAILSCALE=1` to run an isolated daemon without discovery, network sharing or login registration.

The daemon looks for Claude Code on the host’s `PATH`, then in `~/.local/bin`. Set `UNIMUX_CLAUDE_PATH` to an absolute executable path to override discovery. Use `UNIMUX_CODEX_PATH` to select a Codex executable.

</details>

For direct daemon integrations, see the [WebSocket API reference](docs/websocket-api.md).
