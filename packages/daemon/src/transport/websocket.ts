import { createServer, type RequestListener, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  MAX_FRAME_BYTES, MAX_OUTPUT_BUFFER_BYTES, PROTOCOL_VERSION, messageFrames, MessageFrames, hello, requestEnvelope, rpcError,
} from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { RpcClient, SendNotification } from "./rpc.js";
import { tokenMatches } from "./auth.js";

const MAX_CLIENTS = 64;
const AUTH_TIMEOUT_MS = 5000;

type RpcId = string | number | null;

export async function openWebSocket(options: {
  port: number;
  origin?: string;
  token: string;
  instanceId: string;
  serve: RequestListener;
  connect(send: SendNotification, httpOrigin: string): RpcClient;
}): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(options.serve);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    if (request.url !== "/rpc" || (origin && origin !== options.origin) || wss.clients.size >= MAX_CLIENTS) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  wss.on("connection", (socket) => {
    let client: RpcClient | undefined;
    const frames = new MessageFrames();
    const authTimer = setTimeout(() => socket.close(1008, "Authentication required"), AUTH_TIMEOUT_MS);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(authTimer);
      client?.close();
    });
    socket.on("message", (data, isBinary) => {
      let id: RpcId = null;
      try {
        if (isBinary) throw new RpcError(rpcError.invalidRequest, "Expected a JSON text frame");
        let parsed: unknown;
        try {
          parsed = frames.accept(data.toString(), !!client);
          if (parsed === undefined) return;
        } catch {
          frames.reset();
          throw new RpcError(rpcError.parse, "Invalid JSON transfer");
        }
        const request = requestEnvelope.safeParse(parsed);
        if (!request.success) throw new RpcError(rpcError.invalidRequest, "Invalid JSON-RPC request");
        id = request.data.id;
        const { method, params } = request.data;
        if (!client) {
          const handshake = method === "hello" ? hello.safeParse(params) : undefined;
          if (!handshake?.success || !tokenMatches(options.token, handshake.data.token)) {
            throw new RpcError(rpcError.unauthorized, "Authentication required");
          }
          if (handshake.data.version !== PROTOCOL_VERSION) {
            throw new RpcError(rpcError.version, `Expected protocol version ${PROTOCOL_VERSION}`);
          }
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP address");
          client = options.connect(message => sendFrame(socket, message), `http://127.0.0.1:${address.port}`);
          clearTimeout(authTimer);
          result(socket, id, { version: PROTOCOL_VERSION, instanceId: options.instanceId });
          return;
        }
        const { handlers } = client;
        if (!Object.hasOwn(handlers, method)) throw new RpcError(rpcError.methodNotFound, "Unknown method");
        const value = handlers[method]!(params);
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
        if (!client) socket.close(1008, "Authentication failed");
      }
    });
  });

  try {
    await listen(server, options.port);
  } catch (error) {
    wss.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    url: `ws://127.0.0.1:${address.port}/rpc`,
    close: async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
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
