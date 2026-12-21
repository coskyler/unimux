import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

export interface Device {
  id: string;
  name: string;
  userId: number;
  online: boolean;
  addresses: string[];
  port: number;
}

export interface Tailnet {
  status(): Promise<{ self: Device; peers: Device[] }>;
  verify(peer: Device, address: string): Promise<boolean>;
}

async function invoke(args: string[]): Promise<unknown> {
  const installed = process.platform === "darwin" ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    : process.platform === "win32" && process.env.ProgramFiles ? join(process.env.ProgramFiles, "Tailscale", "tailscale.exe")
    : undefined;
  const { stdout } = await promisify(execFile)(installed && existsSync(installed) ? installed : "tailscale", args, {
    timeout: 5000, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function personal(node: Record<string, unknown>) {
  return !node.Expired && !node.AltSharerUserID && (!node.Tags || Array.isArray(node.Tags) && !node.Tags.length);
}

function tailAddress(ip: unknown): ip is string {
  if (typeof ip !== "string") return false;
  if (isIPv6(ip)) return /^fd7a:115c:a1e0:/i.test(ip) && !ip.includes("%");
  if (!isIPv4(ip)) return false;
  const [a, b = 0] = ip.split(".").map(Number);
  return a === 100 && b >= 64 && b < 128;
}

function device(value: unknown, port: number): Device | undefined {
  const row = record(value);
  const { ID: id, UserID: userId, HostName, DNSName, TailscaleIPs } = row;
  if (!personal(row) || !id || typeof id !== "string" || typeof userId !== "number" ||
      !Number.isSafeInteger(userId) || userId <= 0 || !Array.isArray(TailscaleIPs)) return;
  const addresses = TailscaleIPs.filter(tailAddress);
  const name = (typeof DNSName === "string" && DNSName.split(".", 1)[0]?.trim()) ||
    (typeof HostName === "string" && HostName.trim()) || id;
  if (addresses.length) return { id, userId, port, addresses, online: row.Online === true, name };
}

export function tailscale(port: number, run = invoke): Tailnet {
  const lookups = new Map<string, Promise<unknown>>();
  return {
    async status() {
      const info = record(await run(["status", "--json"]).catch((error: NodeJS.ErrnoException) => {
        throw new Error(error?.code === "ENOENT" ? "Tailscale is not installed." : "Tailscale is unavailable.");
      }));
      const self = device(info.Self, port);
      if (info.BackendState !== "Running" || !self?.online) {
        throw new Error("Connect Tailscale with your personal account to discover hosts.");
      }
      const peers = Object.values(record(info.Peer)).flatMap(value => {
        const peer = device(value, port);
        return peer && peer.userId === self.userId && peer.id !== self.id ? [peer] : [];
      });
      const names = Map.groupBy([self, ...peers], node => node.name.toLowerCase());
      for (const group of names.values()) {
        if (group.length > 1) for (const node of group) node.name += " (" + node.addresses[0] + ")";
      }
      return { self, peers };
    },
    async verify(peer, address) {
      if (!peer.addresses.includes(address) || !tailAddress(address)) return false;
      let lookup = lookups.get(address);
      if (!lookup) {
        lookup = run(["whois", "--json", address]).catch(() => null).finally(() => lookups.delete(address));
        lookups.set(address, lookup);
      }
      const identity = record(await lookup);
      const node = record(identity.Node);
      return personal(node) && node.MachineAuthorized !== false && node.StableID === peer.id &&
        node.User === peer.userId && record(identity.UserProfile).ID === peer.userId;
    },
  };
}
