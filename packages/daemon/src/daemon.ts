import { createHostService } from "./hosts/service.js";
import { createDesktopService } from "./services/desktop/service.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { route } from "./transport/rpc.js";
import { listDirectory } from "./services/directory.js";
import { directoryList, cliHelp, PROTOCOL_VERSION } from "@unimux/daemon-protocol";
import type { DaemonConfig } from "./config.js";
import { createGitService } from "./services/git/service.js";
import { openAgentService } from "./services/agent/service.js";
import type { Provider, ProviderDefinition } from "./services/agent/providers/types.js";
import type { SessionTiming } from "./services/agent/sessions/manager.js";
import { makeToken, writePrivateJson, type Discovery } from "./transport/auth.js";
import { openWebSocket, type Endpoint } from "./transport/websocket.js";

export async function startDaemon(config: DaemonConfig, providers: readonly (Provider | ProviderDefinition)[], timing?: SessionTiming): Promise<{
  discovery: Discovery;
  discoveryPath: string;
  close(): Promise<void>;
}> {
  await using startup = new AsyncDisposableStack();
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(config.dataDir, "daemon.lock"), { timeout: 0 });
  startup.defer(() => lock.close());
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    throw new Error(`Cannot acquire the daemon lock at ${config.dataDir}`, { cause: error });
  }

  const discoveryPath = join(config.dataDir, "discovery.json");
  startup.defer(() => rmSync(discoveryPath, { force: true }));
  const agent = await openAgentService(config.dataDir, providers, timing);
  startup.defer(() => agent.close());
  const desktop = createDesktopService(agent.cli);
  const git = createGitService((id, ticket) => hosts.source(id, ticket));
  startup.defer(() => git.close());
  const token = makeToken();
  const instanceId = randomUUID();
  const endpoint: Endpoint = {
    instanceId,
    serve(request, response, peerId) {
      if (peerId && request.method === "GET" && request.url?.startsWith("/source/")) {
        return void git.transfers.serve(peerId, request.url.slice("/source/".length), response);
      }
      agent.serve(request, response);
    },
    connect(send, origin, peerId) {
      const agentClient = agent.connect(send, origin, !!peerId);
      const gitClient = git.connect(send, peerId);
      const hostClient = !peerId ? hosts.connect(send) : undefined;
      const desktopClient = desktop.connect(send, peerId ? agentClient.follows : undefined);
      const desktopMethods = !peerId ? {
        ...hostClient?.handlers, ...desktopClient.handlers,
        "cli.help": route(cliHelp, ({ sessionId, prefix }) => agent.cli.help(sessionId, prefix)),
        "daemon.shutdownForUpdate": () => { setImmediate(() => void close().catch(console.error)); return true; },
      } : desktopClient.observer;
      return {
        handlers: {
          ...agentClient.handlers, ...gitClient.handlers, ...desktopMethods,
          "directory.list": route(directoryList, listDirectory),
        },
        close() { hostClient?.close(); desktopClient.close(); gitClient.close(); agentClient.close(); },
      };
    },
  };
  const hosts = createHostService(config.dataDir, config.tailnet, endpoint);
  startup.defer(() => hosts.close());
  const socket = await openWebSocket({
    ...endpoint, serve: hosts.serve, port: config.port,
    access: { kind: "local", origin: config.origin, token, openPeer: hosts.openPeer },
  });
  startup.defer(() => socket.close());
  const discovery = { url: socket.url, token, version: PROTOCOL_VERSION, instanceId, pid: process.pid };
  writePrivateJson(discoveryPath, discovery);

  const resources = startup.move();
  let closing: Promise<void> | undefined;
  const close = () => closing ??= resources.disposeAsync();
  return { discovery, discoveryPath, close };
}
