import type { Socket } from "node:net";
import type { HostCatalog } from "@unimux/daemon-protocol";

export interface Device {
  id: string;
  name: string;
  userId: string;
  online: boolean;
  addresses: string[];
  port: number;
}

export interface NetworkStatus {
  state: NonNullable<HostCatalog["connection"]>;
  account?: string;
  self?: Device;
  peers: Device[];
}

export type Accept = (socket: Socket, address: string, peerId: string) => void;

// A connection owns one embedded device for the lifetime of the global opt-in.
// Both directions yield authenticated streams, never arbitrary OS routes.
export interface Tailnet {
  open(changed: () => void): TailnetConnection;
}

export interface TailnetConnection {
  readonly closed: boolean;
  status(signal: AbortSignal): Promise<NetworkStatus>;
  login(): Promise<string>;
  logout(): Promise<void>;
  listen(self: Device, accept: Accept): Promise<() => Promise<void>>;
  dial(peer: Device, address: string, signal: AbortSignal): Promise<Socket>;
  close(): Promise<void>;
}
