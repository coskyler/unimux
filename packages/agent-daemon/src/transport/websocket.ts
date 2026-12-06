import { createServer, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  MAX_FRAME_BYTES, MAX_OUTPUT_BUFFER_BYTES, PROTOCOL_VERSION, messageFrames, MessageFrames, methods, requestEnvelope, rpcError, type SessionEvent,
} from "@unimux/agent-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { SessionManager } from "../sessions/manager.js";
import { ClientInspections, ConnectionInspections } from "../sessions/connections.js";
import { htmlPreviewPage, htmlPreviewPolicy } from "./html-preview.js";
import { MediaAccess } from "./media.js";
import type { AttachmentUpload } from "../sessions/attachments.js";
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
  const inspections = new ConnectionInspections(manager);
  const media = new MediaAccess(manager);
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/html-preview") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": htmlPreviewPolicy,
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      }).end(htmlPreviewPage);
    } else void media.serve(request, response);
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
    const frames = new MessageFrames();
    const stopAuth = registry.onAuth((provider, state) => {
      if (authenticated) send(socket, { jsonrpc: "2.0", method: "provider.auth.changed", params: { provider, state } });
    });
    const connections = new ClientInspections(inspections, handle => send(socket, { jsonrpc: "2.0", method: "connections.changed", params: { handle } }));
    const quotaWatches = new Map<string, () => void>();
    const telemetryWatches = new Map<string, () => void>();
    const subscribed = new Set<string>();
    const authTimer = setTimeout(() => socket.close(1008, "Authentication required"), AUTH_TIMEOUT_MS);
    const removeSubscription = (sessionId: string) => {
      subscribed.delete(sessionId);
      const clients = subscribers.get(sessionId);
      clients?.delete(socket);
      if (clients?.size === 0) subscribers.delete(sessionId);
    };
    // One disk-backed writer per connection; no user-defined temp paths.
    let upload: { id: string; name: string; mimeType: string; size: number; writer: Promise<AttachmentUpload> } | undefined;
    const abortUpload = async () => {
      const current = upload;
      upload = undefined;
      if (current) await (await current.writer).abort();
    };
    function mediaBase() {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Media server unavailable");
      return `http://127.0.0.1:${address.port}`;
    }
    const handlers: Record<Exclude<keyof typeof methods, "hello">, Handler> = {
      "html.preview.url": route(methods["html.preview.url"], () => ({ url: mediaBase() + "/html-preview" })),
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
      "provider.details": route(methods["provider.details"], ({ provider, cwd }) => registry.details(provider, cwd)),
      "session.background.stop": route(methods["session.background.stop"], ({sessionId,workId}) => manager.stopBackgroundWork(sessionId,workId)),
      "session.telemetry.watch": route(methods["session.telemetry.watch"], ({ sessionId, enabled }) => {
        telemetryWatches.get(sessionId)?.();
        telemetryWatches.delete(sessionId);
        if (!enabled) return null;
        const { state, stop } = manager.watchTelemetry(sessionId, state => send(socket, {
          jsonrpc: "2.0", method: "session.telemetry.changed", params: { sessionId, state },
        }));
        telemetryWatches.set(sessionId, stop);
        return state;
      }),
      "connections.open": route(methods["connections.open"], scope => connections.open(scope)),
      "connections.read": route(methods["connections.read"], p => connections.get(p.handle).read(p.refresh)),
      "connections.action": route(methods["connections.action"], p => connections.get(p.handle).act(p.connectionId, p.action)),
      "connections.close": route(methods["connections.close"], p => { connections.close(p.handle); return null; }),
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
      "session.history": route(methods["session.history"], ({ sessionId, ...query }) =>
        manager.history(sessionId, query)),
      "attachment.stage": route(methods["attachment.stage"], ({ path }) => manager.stageAttachment(path)),
      "attachment.url": route(methods["attachment.url"], async ({ sessionId, file }) => {
        const attachment = await manager.authorizeAttachment(file, sessionId);
        return { url: media.url(mediaBase(), {attachment}) };
      }),
      "session.file.url": route(methods["session.file.url"], ({sessionId, source}) => {
        return media.referencedFileUrl(mediaBase(), manager.sessionDirectory(sessionId), source);
      }),
      "session.item.text": route(methods["session.item.text"], ({sessionId,itemId,revision,offset}) => manager.readStreamingText(sessionId,itemId,revision,offset)),
      "session.item.read": route(methods["session.item.read"], ({sessionId,itemId,revision,offset}) => manager.readItem(sessionId,itemId,revision,offset)),
      "attachment.upload.abort": route(methods["attachment.upload.abort"], async ({ uploadId }) => { if (upload?.id === uploadId) await abortUpload(); }),
      "attachment.upload": route(methods["attachment.upload"], async ({ uploadId, name, mimeType, size, offset, data }) => {
        const bytes = Buffer.from(data, "base64");
        if ((!bytes.length && size !== 0) || bytes.length > 128 * 1024 || bytes.toString("base64") !== data) throw new RpcError(rpcError.invalidParams, "Invalid attachment chunk");
        if (offset === 0) {
          if (upload) throw new RpcError(rpcError.conflict, "Another attachment is being uploaded");
          upload = { id: uploadId, name, mimeType, size, writer: manager.beginAttachment(name, mimeType, size) };
        }
        const current = upload;
        if (!current || current.id !== uploadId || current.name !== name || current.mimeType !== mimeType || current.size !== size)
          throw new RpcError(rpcError.conflict, "Attachment upload is out of sequence");
        let writer: AttachmentUpload | undefined;
        try {
          writer = await current.writer;
          const result = await writer.append(bytes, offset);
          if (result && upload === current) upload = undefined;
          return result;
        } catch (error) {
          // A conflicting chunk must not cancel a legitimate writer. A failed
          // writer, however, no longer owns the upload slot.
          if (upload === current && !writer?.active) upload = undefined;
          throw error;
        }
      }),
      "session.send": route(methods["session.send"], ({ sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId }) =>
        manager.send(sessionId, clientMessageId, text, literal, attachments, delivery, expectedTurnId)),
      "session.command": route(methods["session.command"], ({ sessionId, clientMessageId, commandId, text, delivery, attachments }) =>
        manager.command(sessionId, clientMessageId, commandId, text, delivery, attachments)),
      "session.queue.remove": route(methods["session.queue.remove"], ({ sessionId, clientMessageId }) => manager.removeQueued(sessionId, clientMessageId)),
      "session.queue.withdraw": route(methods["session.queue.withdraw"], p => manager.withdrawQueued(p.sessionId, p.clientMessageId, p.withdrawalId)),
      "session.queue.steer": route(methods["session.queue.steer"], p => manager.steerQueued(p.sessionId, p.clientMessageId, p.expectedTurnId)),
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
      connections.dispose();
      void abortUpload().catch(() => {});
      clearTimeout(authTimer);
      stopAuth();
      for (const stop of quotaWatches.values()) stop();
      for (const stop of telemetryWatches.values()) stop();
      for (const sessionId of subscribed) removeSubscription(sessionId);
    });
    socket.on("message", (data, isBinary) => {
      let id: RpcId = null;
      try {
        if (isBinary) throw new RpcError(rpcError.invalidRequest, "Expected a JSON text frame");
        let parsed: unknown;
        try {
          parsed = frames.accept(data.toString(), authenticated);
          if (parsed === undefined) return;
        } catch {
          frames.reset();
          throw new RpcError(rpcError.parse, "Invalid JSON transfer");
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
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await inspections.shutdown();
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

const outbound = new WeakMap<WebSocket, { queue: string[]; bytes: number; sending: boolean }>();

function sendFrame(socket: WebSocket, payload: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const state = outbound.get(socket) ?? { queue: [], bytes: 0, sending: false };
  outbound.set(socket, state);
  // Backpressure is per consumer, not a size limit on an individual message.
  // A slow consumer reconnects against canonical persisted history.
  if (state.queue.length && state.bytes > MAX_OUTPUT_BUFFER_BYTES) {
    socket.terminate();
    return;
  }
  state.queue.push(payload);
  state.bytes += Buffer.byteLength(payload);
  if (state.sending) return;
  state.sending = true;
  void (async () => {
    try {
      while (state.queue.length && socket.readyState === WebSocket.OPEN) {
        const next = state.queue.shift()!;
        state.bytes -= Buffer.byteLength(next);
        for (const frame of messageFrames(next)) {
          await new Promise<void>((resolve, reject) => socket.send(frame, error => error ? reject(error) : resolve()));
        }
      }
    } catch { socket.terminate(); }
    finally { state.sending = false; state.queue.length = 0; state.bytes = 0; }
  })();
}
