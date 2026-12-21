import { get } from "node:http";
import { isIPv6 } from "node:net";
import { hostIdentity, PROTOCOL_VERSION, rpcError, type HostIdentity, type PeerHost } from "@unimux/daemon-protocol";
import { RpcError } from "../errors.js";
import type { Device, Tailnet } from "./tailscale.js";

export interface PeerRoute {
  address: string;
  port: number;
  localAddress: string;
  signal: AbortSignal;
}

interface Entry {
  descriptor: PeerHost;
  device: Device;
  route?: PeerRoute & { lifetime: AbortController };
}

function probe(address: string, localAddress: string, port: number, signal: AbortSignal): Promise<HostIdentity> {
  return new Promise((resolve, reject) => {
    const req = get({ host: address, localAddress, port, path: "/host", agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("Host unavailable"));
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 128 * 1024) req.destroy(new Error("Invalid host identity"));
      });
      response.once("error", reject);
      response.once("end", () => {
        try { resolve(hostIdentity.parse(JSON.parse(body))); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
  });
}

/** Addresses are disposable. Only a verified advertisement can create a route for a host ID. */
export class PeerDirectory {
  private entries = new Map<string, Entry>();
  private owner?: string;
  issue?: string;

  constructor(private readonly localId: string, private readonly tailnet?: Tailnet) {}

  get hosts() {
    return [...this.entries.values()].map(entry => entry.descriptor)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  private async discover(self: Device, peer: Device, signal: AbortSignal): Promise<Entry | undefined> {
    const previous = this.entries.get(peer.id);
    if (peer.online) {
      for (const address of peer.addresses) {
        if (signal.aborted) return;
        const localAddress = self.addresses.find(ip => isIPv6(ip) === isIPv6(address));
        if (!localAddress) continue;
        try {
          const identity = await probe(address, localAddress, peer.port, signal);
          if (signal.aborted || !await this.tailnet?.verify(peer, address, signal)) continue;
          const descriptor = { ...identity, name: peer.name, online: true };
          const old = previous?.route;
          if (old && previous.descriptor.id === identity.id && previous.descriptor.version === identity.version &&
              old.address === address && old.localAddress === localAddress && old.port === peer.port) {
            return { descriptor, device: peer, route: old };
          }
          const lifetime = new AbortController();
          return { descriptor, device: peer, route: { address, localAddress, port: peer.port, lifetime, signal: lifetime.signal } };
        } catch { /* The device may lack a daemon or only listen on the other address family. */ }
      }
    }
    if (previous) return { device: peer, descriptor: { ...previous.descriptor, name: peer.name, online: false } };
  }

  async refresh(self: Device | undefined, peers: Device[], signal: AbortSignal) {
    const owner = self && JSON.stringify([self.id, self.userId]);
    if (owner && this.owner !== owner) {
      this.clear();
      this.owner = owner;
    }
    const entries: (Entry | undefined)[] = self ? await Promise.all(peers.map(peer => this.discover(self, peer, signal))) :
      [...this.entries.values()].map(({ device, descriptor }) => ({ device, descriptor: { ...descriptor, online: false } }));
    if (signal.aborted) return;
    const next = new Map<string, Entry>();
    this.issue = undefined;
    // Re-enrolling in Tailscale can leave the old node offline alongside the new one.
    const hosts = Map.groupBy(entries.filter(entry => entry !== undefined), entry => entry.descriptor.id);
    for (const [id, candidates] of hosts) {
      const live = candidates.filter(entry => entry.route);
      if (id === this.localId || live.length > 1) {
        this.issue = "Multiple devices share the same Unimux identity. Disable sharing on the duplicate to reconnect.";
        continue;
      }
      const entry = live[0] ?? candidates[0]!;
      next.set(entry.device.id, entry);
    }
    for (const [id, entry] of this.entries) {
      if (entry.route && next.get(id)?.route !== entry.route) entry.route.lifetime.abort();
    }
    this.entries = next;
  }

  async resolve(id: string): Promise<PeerRoute> {
    const entry = [...this.entries.values()].find(entry => entry.descriptor.id === id);
    if (!entry?.route) throw new RpcError(rpcError.unavailable, "Host is offline or unavailable.");
    if (entry.descriptor.version !== PROTOCOL_VERSION) throw new RpcError(rpcError.version, "Host uses a different protocol version.");
    if (!await this.tailnet?.verify(entry.device, entry.route.address, entry.route.signal) || entry.route.signal.aborted) {
      throw new RpcError(rpcError.unavailable, "Host identity is unavailable.");
    }
    return entry.route;
  }

  clear() {
    this.issue = undefined;
    this.owner = undefined;
    for (const entry of this.entries.values()) entry.route?.lifetime.abort();
    this.entries.clear();
  }
}
