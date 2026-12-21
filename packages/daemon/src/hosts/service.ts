import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { hostIdentity, hostMethods, PROTOCOL_VERSION, rpcError, type HostCatalog } from "@unimux/daemon-protocol";
import type { DaemonConfig } from "../config.js";
import { errorMessage, RpcError } from "../errors.js";
import { writePrivateJson } from "../transport/auth.js";
import { notification, route, type SendNotification } from "../transport/rpc.js";
import { openWebSocket, type Endpoint } from "../transport/websocket.js";
import { connectPeer, readPeerSource, servePeerMedia } from "./client.js";
import { PeerDirectory } from "./peers.js";
import type { Device } from "./tailscale.js";

function preferences(path: string): { id: string; sharing: boolean; issue?: string } {
  if (!existsSync(path)) {
    const initial = { id: randomUUID(), sharing: true };
    writePrivateJson(path, initial);
    return initial;
  }
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (typeof saved.sharing !== "boolean") throw new Error("Invalid sharing preference");
    return { id: hostIdentity.shape.id.parse(saved.id), sharing: saved.sharing };
  } catch {
    return { id: randomUUID(), sharing: false, issue: "Cannot read hosts.json. Sharing is off until you enable it again." };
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
  let issue: string | undefined;
  let startupIssue: string | undefined;
  let pendingDisable = false;
  let closed = false;
  let state: HostCatalog;

  function publish() {
    const next: HostCatalog = {
      local: { ...identity, name: self?.name ?? hostname() }, sharing: settings.sharing,
      listening: listeners.size > 0, peers: directory.hosts,
      issue: !tailnet ? "Tailscale is disabled for this daemon." : settings.issue ?? startupIssue ?? issue ?? directory.issue,
    };
    if (JSON.stringify(next) !== JSON.stringify(state)) {
      state = next;
      for (const send of observers) send(notification("hosts.changed", {}));
    }
    return state;
  }

  function save(sharing: boolean) {
    try {
      writePrivateJson(path, { id: settings.id, sharing });
      settings.issue = undefined;
      pendingDisable = false;
    } catch (error) {
      const message = "Could not save hosts.json. " + errorMessage(error);
      if (sharing) throw new RpcError(rpcError.unavailable, message);
      pendingDisable = true;
      settings.issue = "Remote access is off but may resume after restart. " + message;
    }
  }

  function owner(address: string) {
    return peers.find(peer => peer.online && peer.addresses.includes(address));
  }

  async function verify(address: string) {
    const peer = owner(address);
    if (!peer || !tailnet || !await tailnet.verify(peer, address)) return;
    if (!closed && settings.sharing && owner(address)?.id === peer.id && self?.userId === peer.userId) return peer.id;
  }

  async function stopListening() {
    const active = [...listeners.values()];
    listeners.clear();
    await Promise.all(active.map(listener => listener.close()));
  }

  let registered: boolean | undefined;
  let registration = Promise.resolve();
  function syncStartup() {
    if (!tailnet || !startup) return;
    return registration = registration.then(async () => {
      const enabled = settings.sharing;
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

  async function reconcile() {
    if (pendingDisable) save(false);
    issue = undefined;
    const previous = self;
    try {
      const network = await tailnet?.status();
      self = network?.self;
      peers = network?.peers ?? [];
    } catch (error) {
      self = undefined;
      peers = [];
      issue = errorMessage(error);
    }
    const addresses = !closed && settings.sharing && self ? self.addresses : [];
    for (const [address, listener] of listeners) {
      if (!addresses.includes(address) || previous?.id !== self?.id || previous?.userId !== self?.userId || previous?.port !== self?.port) {
        listeners.delete(address);
        await listener.close();
      } else await listener.revalidate();
    }
    for (const address of addresses) {
      if (!self || closed || !settings.sharing || listeners.has(address)) continue;
      try {
        const listener = await openWebSocket({ ...endpoint, port: self.port,
          access: { kind: "tailnet", address, identity, verify } });
        if (closed || !settings.sharing) await listener.close();
        else listeners.set(address, listener);
      } catch (error) {
        issue = "Could not share this host. " + errorMessage(error);
      }
    }
    await Promise.all([directory.refresh(self, peers), syncStartup()]);
    return publish();
  }

  let refreshing: Promise<HostCatalog> | undefined;
  function refresh() {
    return refreshing ??= reconcile().finally(() => { refreshing = undefined; });
  }

  async function update({ sharing }: { sharing: boolean }) {
    save(sharing);
    settings.sharing = sharing;
    if (!sharing) {
      if (self) issue = undefined;
      await Promise.all([stopListening(), syncStartup()]);
      return publish();
    }
    await refreshing;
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

  publish();
  const poll = () => { void refresh().catch(console.error); };
  const timer = tailnet && setInterval(poll, 15_000);
  if (tailnet) poll();
  return {
    connect,
    serve: servePeerMedia(directory, endpoint.serve),
    source: (id: string, ticket: string) => readPeerSource(directory, id, ticket),
    openPeer: (id: string, mediaPort: number) => connectPeer(directory, id, mediaPort),
    async close() {
      closed = true;
      directory.close();
      clearInterval(timer);
      await refreshing;
      await registration;
      await stopListening();
      if (pendingDisable) save(false);
    },
  };
}
