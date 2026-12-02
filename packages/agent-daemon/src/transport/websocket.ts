import { createServer, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  MAX_FRAME_BYTES, MAX_OUTPUT_BUFFER_BYTES, PROTOCOL_VERSION, methods, requestEnvelope, rpcError, type SessionEvent,
} from "@unimux/agent-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { SessionManager } from "../sessions/manager.js";
import { tokenMatches } from "./auth.js";

const MAX_CLIENTS = 64;
const AUTH_TIMEOUT_MS = 5000;

type Handler = (params: unknown) => unknown;
type RpcId = string | number | null;

function route<T>(
  schema: { safeParse(params: unknown): { success: true; data: T } | { success: false; error: {
    issues: readonly { message: string }[];
  } } },
  handle: (params: T) => unknown,
): Handler {
  return (params) => {
    const result = schema.safeParse(params);
    if (!result.success) throw new RpcError(rpcError.invalidParams, result.error.issues[0]?.message ?? "Invalid parameters");
    return handle(result.data);
  };
}

export async function openWebSocket(options: {
  port: number;
  origin?: string;
  token: string;
  instanceId: string;
  registry: ProviderRegistry;
  manager: SessionManager;
}): Promise<{ url: string; close(): Promise<void> }> {
  const { manager, registry } = options;
  const server = createServer((_, response) => {
    response.writeHead(404);
    response.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const subscribers = new Map<string, Set<WebSocket>>();
  const unlisten = manager.listen((event) => broadcast(subscribers, event));

  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    if (request.url !== "/rpc" || (origin && origin !== options.origin) || wss.clients.size >= MAX_CLIENTS) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  wss.on("connection", (socket) => {
    let authenticated = false;
    const stopAuth = registry.onAuth((provider, state) => {
      if (authenticated) send(socket, { jsonrpc: "2.0", method: "provider.auth.changed", params: { provider, state } });
    });
    const quotaWatches = new Map<string, () => void>();
    const subscribed = new Set<string>();
    const authTimer = setTimeout(() => socket.close(1008, "Authentication required"), AUTH_TIMEOUT_MS);
    const removeSubscription = (sessionId: string) => {
      subscribed.delete(sessionId);
      const clients = subscribers.get(sessionId);
      clients?.delete(socket);
      if (clients?.size === 0) subscribers.delete(sessionId);
    };
    const handlers: Record<Exclude<keyof typeof methods, "hello">, Handler> = {
      "providers.list": route(methods["providers.list"], () => registry.list()),
      "provider.usage.watch": route(methods["provider.usage.watch"], ({ provider, enabled }) => {
        const usage = registry.usage(provider);
        if (!enabled) {
          quotaWatches.get(provider)?.();
          quotaWatches.delete(provider);
        } else if (!quotaWatches.has(provider)) {
          quotaWatches.set(provider, usage.watch(windows =>
            send(socket, { jsonrpc: "2.0", method: "provider.usage.changed", params: { provider, windows } })));
        }
      }),
      "provider.details": route(methods["provider.details"], ({ provider }) => registry.details(provider)),
      "session.configure": route(methods["session.configure"], ({ sessionId, settings }) => manager.configure(sessionId, settings)),
      "provider.auth": route(methods["provider.auth"], ({ provider, ...input }) => registry.auth(provider, input)),
      "provider.commands": route(methods["provider.commands"], (scope) => manager.commands(scope)),
      "sessions.list": route(methods["sessions.list"], (params) => manager.list(params)),
      "session.create": route(methods["session.create"], (params) => manager.create(params)),
      "session.subscribe": route(methods["session.subscribe"], ({ sessionId }) => {
        const snapshot = manager.snapshot(sessionId);
        const clients = subscribers.get(sessionId) ?? new Set<WebSocket>();
        clients.add(socket);
        subscribers.set(sessionId, clients);
        subscribed.add(sessionId);
        return snapshot;
      }),
      "session.unsubscribe": route(methods["session.unsubscribe"], ({ sessionId }) => removeSubscription(sessionId)),
      "session.history": route(methods["session.history"], ({ sessionId, before, limit }) =>
        manager.history(sessionId, before, limit)),
      "attachment.read": route(methods["attachment.read"], ({sessionId,attachmentId,offset})=>manager.readAttachment(sessionId,attachmentId,offset)),
      "attachment.stage": route(methods["attachment.stage"], ({ path }) => manager.stageAttachment(path)),
      "session.send": route(methods["session.send"], ({ sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId }) =>
        manager.send(sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId)),
      "session.command": route(methods["session.command"], ({ sessionId, clientMessageId, commandId, args, delivery, attachments }) =>
        manager.command(sessionId, clientMessageId, commandId, args, delivery, attachments)),
      "session.queue.remove": route(methods["session.queue.remove"], ({ sessionId, clientMessageId }) => manager.removeQueued(sessionId, clientMessageId)),
      "session.queue.start": route(methods["session.queue.start"], ({ sessionId }) => manager.startQueued(sessionId)),
      "session.interrupt": route(methods["session.interrupt"], ({ sessionId, turnId }) =>
        manager.interrupt(sessionId, turnId)),
      "session.respond": route(methods["session.respond"], ({ sessionId, requestId, response }) =>
        manager.respond(sessionId, requestId, response)),
      "session.close": route(methods["session.close"], ({ sessionId }) => manager.close(sessionId)),
      "session.reopen": route(methods["session.reopen"], ({ sessionId }) => manager.reopen(sessionId)),
    };

    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(authTimer);
      stopAuth();
      for (const stop of quotaWatches.values()) stop();
      for (const sessionId of subscribed) removeSubscription(sessionId);
    });
    socket.on("message", (data, isBinary) => {
      let id: RpcId = null;
      try {
        if (isBinary) throw new RpcError(rpcError.invalidRequest, "Expected a JSON text frame");
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          throw new RpcError(rpcError.parse, "Invalid JSON");
        }
        const request = requestEnvelope.safeParse(parsed);
        if (!request.success) throw new RpcError(rpcError.invalidRequest, "Invalid JSON-RPC request");
        id = request.data.id;
        const { method, params } = request.data;
        if (!authenticated) {
          const hello = method === "hello" ? methods.hello.safeParse(params) : undefined;
          if (!hello?.success || !tokenMatches(options.token, hello.data.token)) {
            throw new RpcError(rpcError.unauthorized, "Authentication required");
          }
          if (hello.data.version !== PROTOCOL_VERSION) {
            throw new RpcError(rpcError.version, `Expected protocol version ${PROTOCOL_VERSION}`);
          }
          authenticated = true;
          clearTimeout(authTimer);
          result(socket, id, { version: PROTOCOL_VERSION, instanceId: options.instanceId });
          return;
        }
        if (!Object.hasOwn(handlers, method)) throw new RpcError(rpcError.methodNotFound, "Unknown method");
        const value = handlers[method as keyof typeof handlers](params);
        if (value instanceof Promise) {
          const responseId = id;
          void value.then(
            (resolved) => result(socket, responseId, resolved),
            (error: unknown) => sendError(socket, responseId, error),
          );
        } else {
          result(socket, id, value);
        }
      } catch (error) {
        sendError(socket, id, error);
        if (!authenticated) socket.close(1008, "Authentication failed");
      }
    });
  });

  try {
    await listen(server, options.port);
  } catch (error) {
    unlisten();
    wss.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    url: `ws://127.0.0.1:${address.port}/rpc`,
    close: async () => {
      unlisten();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function result(socket: WebSocket, id: RpcId, value: unknown): void {
  send(socket, { jsonrpc: "2.0", id, result: value ?? null });
}

function sendError(socket: WebSocket, id: RpcId, error: unknown): void {
  if (!(error instanceof RpcError)) console.error("WebSocket handler failed:", errorMessage(error));
  const code = error instanceof RpcError ? error.code : rpcError.internal;
  const message = error instanceof RpcError ? error.message : "Internal daemon error";
  send(socket, { jsonrpc: "2.0", id, error: { code, message } });
}

function broadcast(subscribers: Map<string, Set<WebSocket>>, event: SessionEvent): void {
  const clients = subscribers.get(event.sessionId);
  if (!clients) return;
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: event });
  for (const client of clients) sendFrame(client, notification);
}

function send(socket: WebSocket, payload: unknown): void {
  sendFrame(socket, JSON.stringify(payload));
}

function sendFrame(socket: WebSocket, payload: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount + Buffer.byteLength(payload) > MAX_OUTPUT_BUFFER_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(payload, (error) => { if (error) socket.terminate(); });
}
