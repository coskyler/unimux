import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROTOCOL_VERSION } from "@unimux/agent-protocol";
import type { DaemonConfig } from "./config.js";
import { ProviderRegistry } from "./providers/registry.js";
import type { Provider } from "./providers/types.js";
import { SessionManager, type SessionTiming } from "./sessions/manager.js";
import { AttachmentStore } from "./sessions/attachments.js";
import { SessionStore } from "./sessions/store.js";
import { makeToken, publishDiscovery, type Discovery } from "./transport/auth.js";
import { openWebSocket } from "./transport/websocket.js";

export async function startDaemon(config: DaemonConfig, providers: readonly Provider[], timing?: SessionTiming): Promise<{
  discovery: Discovery;
  discoveryPath: string;
  close(): Promise<void>;
}> {
  const instructions = readFileSync(new URL(import.meta.resolve("#agent-instructions")), "utf8").trim();
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(config.dataDir, "daemon.lock"), { timeout: 0 });
  let store: SessionStore | undefined;
  let manager: SessionManager | undefined;
  let transport: Awaited<ReturnType<typeof openWebSocket>> | undefined;
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      throw new Error(`Cannot acquire the daemon lock at ${config.dataDir}`, { cause: error });
    }
    const registry = new ProviderRegistry(providers);
    const activeStore = store = new SessionStore(join(config.dataDir, "sessions.sqlite"));
    const sessionManager = manager = new SessionManager(registry, activeStore, timing, new AttachmentStore(join(config.dataDir, "attachments")), instructions);
    const token = makeToken();
    const instanceId = randomUUID();
    const socket = transport = await openWebSocket({
      port: config.port, origin: config.origin, token, instanceId, registry, manager: sessionManager,
    });
    const discoveryPath = join(config.dataDir, "discovery.json");
    const discovery = { url: socket.url, token, version: PROTOCOL_VERSION, instanceId, pid: process.pid };
    publishDiscovery(discoveryPath, discovery);

    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try {
        await socket.close();
      } finally {
        try {
          try {
            await sessionManager.shutdown();
          } finally {
            await registry.shutdown();
          }
        } finally {
          try {
            activeStore.close();
            rmSync(discoveryPath, { force: true });
          } finally {
            lock.close();
          }
        }
      }
    })();
    return { discovery, discoveryPath, close };
  } catch (error) {
    await transport?.close().catch(() => {});
    await manager?.shutdown().catch(() => {});
    try {
      store?.close();
    } finally {
      lock.close();
    }
    throw error;
  }
}
