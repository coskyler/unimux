import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { hostIdentity, hostMethods, PROTOCOL_VERSION, rpcError, type HostCatalog, type MethodParameters } from "@unimux/daemon-protocol";
import type { DaemonConfig } from "../config.js";
import { errorMessage, RpcError } from "../errors.js";
import { writePrivateJson } from "../transport/auth.js";
import { notification, route, type SendNotification } from "../transport/rpc.js";
import { openWebSocket, type Endpoint } from "../transport/websocket.js";
import { connectPeer, readPeerSource, servePeerMedia } from "./client.js";
import { PeerDirectory } from "./peers.js";
import type { Device } from "./tailscale.js";

type Preferences = { id: string; enabled: boolean; sharing: boolean };

function writePreferences(path: string, { id, enabled, sharing }: Preferences) {
  writePrivateJson(path, { id, enabled, allowRemoteAccess: sharing });
}

function preferences(path: string): Preferences & { issue?: string } {
  if (!existsSync(path)) {
    const initial = { id: randomUUID(), enabled: false, sharing: false };
    writePreferences(path, initial);
    return initial;
  }
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    return { id: hostIdentity.shape.id.parse(saved.id), enabled: saved.enabled === true, sharing: saved.allowRemoteAccess === true };
  } catch {
    return { id: randomUUID(), enabled: false, sharing: false, issue: "Cannot read hosts.json. Sharing is off until you enable it again." };
  }
}

export function createHostService({ dataDir, tailnet, startup }: DaemonConfig, endpoint: Endpoint) {
  const path = join(dataDir, "hosts.json");
  const settings = preferences(path);
  const identity = { id: settings.id, homeDirectory: homedir(), version: PROTOCOL_VERSION };
  const directory = new PeerDirectory(identity.id, tailnet);
  const listeners = new Map<string, Awaited<ReturnType<typeof openWebSocket>>>();
  const observers = new Set<SendNotification>();
  let self: Device | undefined;
  let peers: Device[] = [];
  let discoveryIssue: string | undefined;
  let listenerIssue: string | undefined;
  let startupIssue: string | undefined;
  let pendingDisable = false;
  let closed = false;
  let network: { controller: AbortController; timer: NodeJS.Timeout; refreshing?: Promise<HostCatalog> } | undefined;
  let state: HostCatalog;

  function publish() {
    const next: HostCatalog = {
      local: { ...identity, name: self?.name ?? hostname() },
      available: !!tailnet, enabled: !!network, sharing: settings.sharing,
      listening: listeners.size > 0, peers: directory.hosts,
      issue: !tailnet ? "Tailscale is disabled for this daemon." : settings.issue ?? discoveryIssue ?? directory.issue,
      sharingIssue: listenerIssue ?? startupIssue,
    };
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      state = next;
      for (const send of observers) send(notification("hosts.changed", {}));
    }
    return state;
  }

  function save(next: Preferences, disabling = false) {
    try {
      writePreferences(path, next);
      settings.issue = undefined;
      pendingDisable = false;
    } catch (error) {
      const message = "Could not save hosts.json. " + errorMessage(error);
      if (!disabling) throw new RpcError(rpcError.unavailable, message);
      pendingDisable = true;
      settings.issue = "Remote access is off but may resume after restart. " + message;
    }
  }

  function owner(address: string) {
    return peers.find(peer => peer.online && peer.addresses.includes(address));
  }

  async function verify(address: string) {
    const signal = network?.controller.signal;
    const peer = owner(address);
    if (!signal || !settings.sharing || !peer || !tailnet || !await tailnet.verify(peer, address, signal)) return;
    if (!signal.aborted && settings.sharing && owner(address)?.id === peer.id && self?.userId === peer.userId) return peer.id;
  }

  async function stopListening() {
    const active = [...listeners.values()];
    listeners.clear();
    await Promise.all(active.map(listener => listener.close()));
  }

  let registered: boolean | undefined = settings.enabled ? undefined : false;
  let registration = Promise.resolve();
  function syncStartup() {
    if (!tailnet || !startup) return;
    return registration = registration.then(async () => {
      const enabled = settings.enabled && settings.sharing;
      // Keep a previous registration through outages. Start registering only after a successful bind.
      if (enabled === registered || (enabled && !listeners.size)) return;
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

  async function reconcile(signal: AbortSignal) {
    discoveryIssue = undefined;
    listenerIssue = undefined;
    const previous = self;
    try {
      const snapshot = await tailnet?.status(signal);
      if (signal.aborted) return state;
      self = snapshot?.self;
      peers = snapshot?.peers ?? [];
    } catch (error) {
      if (signal.aborted) return state;
      self = undefined;
      peers = [];
      discoveryIssue = errorMessage(error);
    }
    const addresses = settings.sharing && self ? self.addresses : [];
    for (const [address, listener] of listeners) {
      if (signal.aborted) return state;
      if (!addresses.includes(address) || previous?.id !== self?.id || previous?.userId !== self?.userId || previous?.port !== self?.port) {
        listeners.delete(address);
        await listener.close();
      } else await listener.revalidate();
    }
    for (const address of addresses) {
      if (signal.aborted) return state;
      if (!self || !settings.sharing || listeners.has(address)) continue;
      try {
        const listener = await openWebSocket({ ...endpoint, port: self.port,
          access: { kind: "tailnet", address, identity, verify } });
        if (signal.aborted || !settings.sharing) await listener.close();
        else listeners.set(address, listener);
      } catch (error) {
        if (signal.aborted) return state;
        if (settings.sharing) listenerIssue = "Could not share this host. " + errorMessage(error);
      }
    }
    if (signal.aborted) return state;
    await Promise.all([directory.refresh(self, peers, signal), syncStartup()]);
    return publish();
  }

  async function refresh() {
    if (pendingDisable) save(settings, true);
    const active = network;
    if (!active) {
      if (startupIssue) await syncStartup();
      return publish();
    }
    return active.refreshing ??= reconcile(active.controller.signal).finally(() => { active.refreshing = undefined; });
  }

  function startNetwork() {
    if (!tailnet || network || closed || !settings.enabled) return;
    network = { controller: new AbortController(), timer: setInterval(poll, 15_000) };
  }

  function stopNetwork() {
    if (!network) return;
    clearInterval(network.timer);
    network.controller.abort();
    network = undefined;
    self = undefined;
    peers = [];
    discoveryIssue = undefined;
    directory.clear();
  }

  async function update(change: MethodParameters<"hosts.update">) {
    if ("enabled" in change && change.enabled && !tailnet) {
      throw new RpcError(rpcError.unavailable, "Tailscale is disabled for this daemon.");
    }
    const disabling = "enabled" in change ? !change.enabled : !change.sharing;
    save({ ...settings, ...change }, disabling);
    Object.assign(settings, change);
    if (!settings.enabled) stopNetwork();
    else startNetwork();
    if (!network || disabling) {
      listenerIssue = undefined;
      const stopped = stopListening();
      publish();
      await Promise.all([stopped, syncStartup()]);
      return publish();
    }
    // The switch must remain reversible even if the first status check stalls.
    publish();
    await network.refreshing;
    return refresh();
  }

  function connect(send: SendNotification) {
    observers.add(send);
    return {
      handlers: {
        "hosts.list": route(hostMethods["hosts.list"], () => state),
        "hosts.refresh": route(hostMethods["hosts.refresh"], refresh),
        "hosts.update": route(hostMethods["hosts.update"], update),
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
      stopNetwork();
      await refreshing;
      await registration;
      await stopListening();
      if (pendingDisable) save(settings, true);
    },
  };
}
