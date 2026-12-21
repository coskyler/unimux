import { once } from "node:events";
import { createConnection, createServer, isIPv6, type Socket } from "node:net";
import type { Accept, Device, NetworkStatus, Tailnet, TailnetConnection } from "../../src/hosts/network.js";

// Simulate the authenticated stream boundary, retaining actual HTTP and WebSockets.
export async function device(name: string, address = "127.0.0.1"): Promise<Device> {
  const server = createServer();
  server.listen(0, address);
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Missing test address");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return { id: name, name, port: bound.port, userId: "10", addresses: [address], online: true };
}

export class TestTailnet implements Tailnet, TailnetConnection {
  trusted = true;
  connected = true;
  closed = true;
  state: NetworkStatus["state"] = "connected";
  changed = () => {};
  private unshare?: () => Promise<void>;
  private streams = new Map<Socket, string>();
  constructor(public self: Device, public peers: Device[]) {}

  open(changed: () => void) {
    this.closed = false;
    this.changed = changed;
    return this;
  }

  async status(): Promise<NetworkStatus> {
    for (const [socket, id] of this.streams) {
      if (!this.trusted || !this.connected || !this.peers.some(p => p.id === id && p.online)) socket.destroy();
    }
    if (!this.connected) throw new Error("Tailscale is disconnected.");
    if (this.state !== "connected") return { state: this.state, peers: [] };
    return structuredClone({ state: this.state, account: "personal@example.org", self: this.self, peers: this.peers });
  }

  async login() { return "https://login.tailscale.com/a/test"; }
  async logout() { this.state = "signIn"; }

  private track(socket: Socket, id: string) {
    this.streams.set(socket, id);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.streams.delete(socket));
    return socket;
  }

  async dial(peer: Device, address: string, signal: AbortSignal) {
    if (this.closed || !this.trusted || !this.connected || !this.peers.some(p => p.id === peer.id && p.online && p.addresses.includes(address))) {
      throw new Error("Unverified test peer.");
    }
    const socket = this.track(createConnection({ host: address, port: peer.port, localAddress: this.self.addresses.find(ip => isIPv6(address) === isIPv6(ip)), signal }), peer.id);
    await once(socket, "connect");
    return socket;
  }

  async listen(self: Device, accept: Accept) {
    if (this.closed || !this.connected || this.state !== "connected" || this.self.id !== self.id || this.self.userId !== self.userId) {
      throw new Error("Unverified test device.");
    }
    const address = self.addresses[0]!;
    const server = createServer(socket => {
      const peer = this.trusted && this.peers.find(p => p.online && p.addresses.includes(socket.remoteAddress ?? ""));
      const id = peer ? peer.id : "";
      accept(this.track(socket, id), address, id);
    });
    server.listen(self.port, address);
    await once(server, "listening");
    return this.unshare = () => {
      this.unshare = undefined;
      return new Promise<void>(resolve => server.close(() => resolve()));
    };
  }

  async close() {
    this.closed = true;
    for (const socket of this.streams.keys()) socket.destroy();
    await this.unshare?.();
  }
}
