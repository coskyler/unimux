import { once } from "node:events";
import { createServer } from "node:net";
import type { Device, Tailnet } from "../../src/hosts/tailscale.js";

// Only Tailscale's device inventory and WhoIs are substituted. All listeners use TCP.
export async function device(name: string, address = "127.0.0.1"): Promise<Device> {
  const server = createServer();
  server.listen(0, address);
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Missing test address");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return { id: name, name, port: bound.port, userId: 10, addresses: [address], online: true };
}

export class TestTailnet implements Tailnet {
  trusted = true;
  connected = true;
  constructor(public self: Device, public peers: Device[]) {}

  async status() {
    if (!this.connected) throw new Error("Tailscale is disconnected.");
    return structuredClone({ self: this.self, peers: this.peers });
  }

  async verify(peer: Device, address: string) {
    return this.trusted && this.connected && this.peers.some(p => p.id === peer.id && p.addresses.includes(address));
  }
}
