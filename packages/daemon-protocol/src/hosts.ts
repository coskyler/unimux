import { z } from "zod";

export const LOCAL_HOST = "local";

export const hostIdentity = z.strictObject({
  id: z.uuid(),
  homeDirectory: z.string().min(1),
  version: z.number().int(),
});
export type HostIdentity = z.infer<typeof hostIdentity>;
export interface PeerHost extends HostIdentity {
  name: string;
  online: boolean;
}
export interface HostCatalog {
  local: HostIdentity & { name: string };
  available: boolean;
  enabled: boolean;
  connection?: "connecting" | "signIn" | "approval" | "restricted" | "connected";
  account?: string;
  sharing: boolean;
  listening: boolean;
  issue?: string;
  sharingIssue?: string;
  peers: PeerHost[];
}

export const remoteHello = z.strictObject({ hostId: z.uuid(), version: z.number().int(), mediaPort: z.number().int().min(1).max(65535).optional() });
const empty = z.strictObject({}).default({});
export const hostMethods = {
  "hosts.list": empty,
  "hosts.refresh": empty,
  "hosts.signIn": empty,
  "hosts.signOut": empty,
  "hosts.update": z.union([z.strictObject({ enabled: z.boolean() }), z.strictObject({ sharing: z.boolean() })]),
};
export type HostResults = Record<Exclude<keyof typeof hostMethods, "hosts.signIn">, HostCatalog> & { "hosts.signIn": { url: string } };
