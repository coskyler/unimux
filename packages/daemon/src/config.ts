import type { Tailnet } from "./hosts/tailscale.js";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const { unimuxProfile } = createRequire(import.meta.url)("#manifest") as { unimuxProfile?: string };

export const isPackaged = !!unimuxProfile;

export interface DaemonConfig {
  dataDir: string;
  port: number;
  origin?: string;
  tailnet?: Tailnet;
  startup?: (enabled: boolean) => Promise<void>;
}

function stateRoot(env: NodeJS.ProcessEnv) {
  return process.platform === "win32"
    ? env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : env.XDG_STATE_HOME || join(homedir(), ".local", "state");
}

export function readHeadlessConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  return { dataDir: resolve(stateRoot(env), "app.unimux.host"), port: 0 };
}

export function tailnetPort(release: boolean) {
  return release ? 46897 : 46898;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const port = Number(env.UNIMUX_PORT ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("UNIMUX_PORT must be an integer from 0 to 65535");
  }
  const origin = env.UNIMUX_ORIGIN;
  if (origin) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("UNIMUX_ORIGIN must be an exact HTTP or HTTPS origin");
    }
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) {
      throw new Error("UNIMUX_ORIGIN must be an exact HTTP or HTTPS origin");
    }
  }
  return {
    dataDir: resolve(unimuxProfile ? join(stateRoot(env), unimuxProfile) : env.UNIMUX_DATA_DIR || join(stateRoot(env), "unimux")),
    port,
    origin,
  };
}
