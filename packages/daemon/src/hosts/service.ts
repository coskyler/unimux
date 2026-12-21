import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { hostIdentity, hostMethods, PROTOCOL_VERSION, rpcError, type HostCatalog, type MethodParameters } from "@unimux/daemon-protocol";
import type { DaemonConfig } from "../config.js";
import { errorMessage, RpcError } from "../errors.js";
import { writePrivateJson } from "../transport/auth.js";
import { notification, route, type SendNotification } from "../transport/rpc.js";
import { peerEndpoint, type Endpoint } from "../transport/websocket.js";
import { connectPeer, readPeerSource, servePeerMedia } from "./client.js";
import type { NetworkStatus, TailnetConnection } from "./network.js";
import { PeerDirectory } from "./peers.js";

type Grant = { userId: string; device: string };
type Preferences = { id: string; enabled: boolean; allowRemoteAccess: Grant | false };
type Network = {
  controller: AbortController;
  timer: NodeJS.Timeout;
  changed?: NodeJS.Timeout;
  node?: TailnetConnection;
  status?: NetworkStatus;
  binding: Promise<void>;
  refreshing?: Promise<HostCatalog>;
};

function preferences(path: string): Preferences & { issue?: string } {
  const initial: Preferences = { id: randomUUID(), enabled: false, allowRemoteAccess: false };
  if (!existsSync(path)) {
    writePrivateJson(path, initial);
    return initial;
  }
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const grant = saved.allowRemoteAccess;
    return { id: hostIdentity.shape.id.parse(saved.id), enabled: saved.enabled === true,
      allowRemoteAccess: typeof grant?.userId === "string" && typeof grant?.device === "string"
        ? { userId: grant.userId, device: grant.device } : false };
  } catch {
    return { ...initial, issue: "Cannot read hosts.json. Sharing is off until you enable it again." };
  }
}

export function createHostService({ dataDir, tailnet, startup }: DaemonConfig, endpoint: Endpoint) {
  const path = join(dataDir, "hosts.json");
  const settings = preferences(path);
  const identity = { id: settings.id, homeDirectory: homedir(), version: PROTOCOL_VERSION };
  const directory = new PeerDirectory(identity.id);
  const observers = new Set<SendNotification>();
  let discoveryIssue: string | undefined;
  let listenerIssue: string | undefined;
  let startupIssue: string | undefined;
  let pendingDisable = false;
  let closed = false;
  let network: Network | undefined;
  let stopping = Promise.resolve();
  let listener: { node: TailnetConnection; close(): Promise<void>; unshare(): Promise<void> } | undefined;
  let state: HostCatalog;

  function publish() {
    const status = network?.status;
    const next: HostCatalog = {
      local: { ...identity, name: status?.self?.name ?? hostname() },
      available: !!tailnet, enabled: !!network, sharing: !!settings.allowRemoteAccess,
      listening: !!listener, peers: directory.hosts,
      connection: network ? status?.state ?? "connecting" : undefined, account: status?.account,
      issue: !tailnet ? "Tailscale is disabled for this daemon." : settings.issue ?? discoveryIssue ?? directory.issue,
      sharingIssue: listenerIssue ?? startupIssue,
    };
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      state = next;
      for (const send of observers) send(notification("hosts.changed", {}));
    }
    return state;
  }

  function save(change: Partial<Preferences>, disabling = false) {
    try {
      const { id, enabled, allowRemoteAccess } = { ...settings, ...change };
      writePrivateJson(path, { id, enabled, allowRemoteAccess });
      settings.issue = undefined;
      pendingDisable = false;
    } catch (error) {
      const message = "Could not save hosts.json. " + errorMessage(error);
      if (!disabling) throw new RpcError(rpcError.unavailable, message);
      pendingDisable = true;
      settings.issue = "Remote access is off but may resume after restart. " + message;
    }
    Object.assign(settings, change);
  }

  async function stopListening(stoppingNode = false) {
    const current = listener;
    listener = undefined;
    listenerIssue = undefined;
    // Closing the node already removes its listener and cancels pending requests.
    if (current) await Promise.all([current.close(), stoppingNode ? undefined : current.unshare()]);
  }

  let registered: boolean | undefined = settings.enabled ? undefined : false;
  let registration = Promise.resolve();
  function syncStartup() {
    if (!tailnet || !startup) return;
    return registration = registration.then(async () => {
      const enabled = settings.enabled && !!settings.allowRemoteAccess;
      // Keep a previous registration through outages. Start registering only after a successful bind.
      if (enabled === registered || (enabled && !listener)) return;
      try {
        await startup(enabled);
        registered = enabled;
        startupIssue = undefined;
      } catch (error) {
        registered = undefined;
        startupIssue = "Could not update login startup. " + errorMessage(error);
      }
    });
  }

  // Status changes and local sharing requests serialize only the listener
  // change. Neither has to start a second round of outgoing probes.
  function syncListener(active: Network) {
    const sync = () => network === active ? applyListener(active) : undefined;
    return active.binding = active.binding.then(sync, sync);
  }

  async function applyListener(active: Network) {
    const { node, status, controller: { signal } } = active;
    const self = status?.self;
    const grant = settings.allowRemoteAccess;
    if (grant && (status?.state === "signIn" || status?.state === "restricted" || (self && (grant.userId !== self.userId || grant.device !== self.id)))) {
      save({ allowRemoteAccess: false }, true);
    }
    if (!settings.allowRemoteAccess || !self || !node || node.closed) return stopListening();
    if (listener?.node === node) return;
    await stopListening();
    if (signal.aborted || !settings.allowRemoteAccess) return;
    const rpc = peerEndpoint(endpoint, identity, self.port);
    try {
      const unshare = await node.listen(self, (socket, address, peerId) => {
        if (signal.aborted || !settings.allowRemoteAccess || node.closed) socket.destroy();
        else rpc.receive(socket, address, peerId);
      });
      if (signal.aborted || !settings.allowRemoteAccess || node.closed) await Promise.all([rpc.close(), unshare()]);
      else listener = { node, close: rpc.close, unshare };
    } catch (error) {
      await rpc.close();
      if (!signal.aborted && settings.allowRemoteAccess) listenerIssue = "Could not share this host. " + errorMessage(error);
    }
  }

  // Coalesce map changes. Keep the periodic check for peers enabling sharing
  // without a corresponding change in the Tailscale device inventory.
  function changed(active: Network) {
    if (network !== active || active.changed) return;
    active.changed = setTimeout(async () => {
      await active.refreshing?.catch(() => {});
      active.changed = undefined;
      if (network !== active) return;
      if (active.node?.closed) {
        active.status = undefined;
        directory.clear();
        if (!discoveryIssue) discoveryIssue = "Tailscale stopped. Retrying automatically.";
        void stopListening().catch(console.error);
        publish();
      } else poll();
    }, 150);
  }

  async function reconcile(active: Network) {
    const { signal } = active.controller;
    try {
      if (!active.node || active.node.closed) {
        await stopping;
        await active.node?.close();
        if (signal.aborted || !tailnet) return state;
        active.node = tailnet.open(() => changed(active));
      }
      const status = await active.node.status(signal);
      if (signal.aborted) return state;
      if (status.state !== "connected" && status.state !== "connecting") directory.clear();
      active.status = status;
      discoveryIssue = undefined;
    } catch (error) {
      if (signal.aborted) return state;
      active.status = undefined;
      discoveryIssue = errorMessage(error);
    }
    await syncListener(active);
    if (signal.aborted) return state;
    publish();
    await Promise.all([directory.refresh(active.node, active.status, signal), syncStartup()]);
    return publish();
  }

  async function refresh() {
    if (pendingDisable) save({}, true);
    const active = network;
    if (!active) {
      if (startupIssue) await syncStartup();
      return publish();
    }
    return active.refreshing ??= reconcile(active).finally(() => { active.refreshing = undefined; });
  }

  function startNetwork() {
    if (!tailnet || network || closed || !settings.enabled) return;
    network = { controller: new AbortController(), timer: setInterval(poll, 15_000), binding: Promise.resolve() };
  }

  function stopNetwork(logout = false) {
    if (!network) return stopping;
    const { node, timer, changed, controller } = network;
    network = undefined;
    clearInterval(timer);
    clearTimeout(changed);
    controller.abort();
    discoveryIssue = undefined;
    directory.clear();
    const shutdown = async () => {
      try {
        // A relay may lose the last TCP packet when the node goes away.
        // Allow the bounded WebSocket close handshake to finish first.
        await stopListening(true);
        if (logout) await node?.logout();
      } finally { await node?.close(); }
    };
    const done = Promise.all([stopping, shutdown()]).then(() => {});
    stopping = done.catch(() => {});
    return done;
  }

  async function update(change: MethodParameters<"hosts.update">) {
    if ("enabled" in change) {
      if (change.enabled && !tailnet) throw new RpcError(rpcError.unavailable, "Tailscale is disabled for this daemon.");
      save(change, !change.enabled);
      if (change.enabled) startNetwork();
    } else {
      const self = network?.status?.self;
      if (change.sharing && !self) throw new RpcError(rpcError.unavailable, "Sign in to Tailscale before enabling remote access.");
      save({ allowRemoteAccess: change.sharing && self ? { userId: self.userId, device: self.id } : false }, !change.sharing);
    }
    if (!settings.enabled || ("sharing" in change && !change.sharing)) {
      const stopped = !settings.enabled ? stopNetwork() : stopListening();
      publish();
      await Promise.all([stopped, syncStartup()]);
      return publish();
    }
    // The switch must remain reversible even if the first status check stalls.
    publish();
    if ("enabled" in change) return refresh();
    if (network) await syncListener(network);
    await syncStartup();
    return publish();
  }

  function requireNode() {
    if (!network?.node || network.node.closed) throw new RpcError(rpcError.unavailable, "Turn on Tailscale first.");
    return network.node;
  }

  async function signIn() {
    const node = requireNode();
    const url = await node.login().catch(error => { throw new RpcError(rpcError.unavailable, errorMessage(error)); });
    if (network?.node !== node) throw new RpcError(rpcError.unavailable, "Tailscale was disabled.");
    return { url };
  }

  async function signOut() {
    requireNode();
    save({ enabled: false, allowRemoteAccess: false }, true);
    const stopped = stopNetwork(true);
    publish();
    try { await Promise.all([stopped, syncStartup()]); }
    catch (error) { throw new RpcError(rpcError.unavailable, errorMessage(error)); }
    return publish();
  }

  function connect(send: SendNotification) {
    observers.add(send);
    return {
      handlers: {
        "hosts.list": route(hostMethods["hosts.list"], () => state),
        "hosts.refresh": route(hostMethods["hosts.refresh"], refresh),
        "hosts.update": route(hostMethods["hosts.update"], update),
        "hosts.signIn": route(hostMethods["hosts.signIn"], signIn),
        "hosts.signOut": route(hostMethods["hosts.signOut"], signOut),
      },
      close() { observers.delete(send); },
    };
  }

  function poll() { void refresh().catch(console.error); }
  startNetwork();
  publish();
  if (network) poll();
  return {
    connect,
    serve: servePeerMedia(directory, endpoint.serve),
    source: (id: string, ticket: string) => readPeerSource(directory, id, ticket),
    openPeer: (id: string, mediaPort: number) => connectPeer(directory, id, mediaPort),
    async close() {
      closed = true;
      const refreshing = network?.refreshing;
      await stopNetwork();
      await refreshing;
      await registration;
      if (pendingDisable) save({}, true);
    },
  };
}
