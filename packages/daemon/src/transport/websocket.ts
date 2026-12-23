import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { isIPv6, type Socket } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  MAX_FRAME_BYTES, MAX_OUTPUT_BUFFER_BYTES, PROTOCOL_VERSION, messageFrames, MessageFrames, hello, remoteHello, requestEnvelope, rpcError, type HostIdentity,
} from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { RpcClient, SendNotification } from "./rpc.js";
import { tokenMatches } from "./auth.js";

const MAX_CLIENTS = 64;
const AUTH_TIMEOUT_MS = 5000;

type RpcId = string | number | null;

export interface Endpoint {
  instanceId: string;
  serve(request: IncomingMessage, response: ServerResponse, peerId?: string): void;
  connect(send: SendNotification, httpOrigin: string, peerId?: string): RpcClient;
}

type Access =
  | { kind: "local"; token: string; origin?: string;
      openPeer(hostId: string, mediaPort: number): Promise<{ socket: WebSocket; instanceId: string }> }
  | { kind: "tailnet"; port: number; identity: HostIdentity };

function authenticate(access: Access, params: unknown, peerId?: string) {
  if (access.kind === "local") {
    const local = hello.safeParse(params);
    if (local.success && tokenMatches(access.token, local.data.token)) return local.data;
  } else {
    const remote = remoteHello.safeParse(params);
    if (remote.success && peerId && remote.data.hostId === access.identity.id) return remote.data;
  }
}

export function authority(address: string, port: number) {
  return (isIPv6(address) ? "[" + address + "]" : address) + ":" + port;
}

function rpcServer(options: Endpoint, access: Access) {
  const connections = new Set<Socket>();
  const verified = new WeakMap<Socket, { address: string; peerId: string }>();
  let closing = false;

  function authorize({ socket, headers }: IncomingMessage) {
    if (access.kind === "local") return true;
    const stream = verified.get(socket);
    return !!stream?.peerId && !closing && !socket.destroyed && headers.origin === undefined &&
      headers.host === authority(stream.address, access.port);
  }

  const server = createServer((request, response) => {
    if (access.kind === "local") return options.serve(request, response);
    response.setHeader("Connection", "close");
    if (!authorize(request)) response.writeHead(403).end();
    else if (request.method === "GET" && request.url === "/host") {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(access.identity));
    } else options.serve(request, response, verified.get(request.socket)!.peerId);
  });
  server.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  const wss = new WebSocketServer({
    noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false,
    ...(access.kind === "tailnet" && { closeTimeout: 1000 }),
  });
  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    socket.on("error", () => socket.destroy());
    if (request.url !== "/rpc" || (origin && (access.kind !== "local" || origin !== access.origin)) ||
        !authorize(request) || closing || wss.clients.size >= MAX_CLIENTS) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      connections.delete(request.socket);
      accept(ws, request);
    });
  });

  function accept(socket: WebSocket, request: IncomingMessage) {
    const stream = verified.get(request.socket);
    const peerId = stream?.peerId;
    const port = access.kind === "local" ? request.socket.localPort! : access.port;
    const httpOrigin = "http://" + authority(stream?.address ?? "127.0.0.1", port);
    let client: RpcClient | undefined;
    const frames = new MessageFrames();
    let nextProgress = 0;
    const authTimer = setTimeout(() => socket.close(1008, "Authentication required"), AUTH_TIMEOUT_MS);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(authTimer);
      client?.close();
    });
    socket.on("message", receive);
    function receive(data: RawData, isBinary: boolean) {
      if (closing) return;
      let id: RpcId = null;
      try {
        if (isBinary) throw new RpcError(rpcError.invalidRequest, "Expected a JSON text frame");
        let parsed: unknown;
        try {
          parsed = frames.accept(data.toString(), !!client);
          if (parsed === undefined) {
            // A health check can be queued behind this upload in the sender's
            // tunnel. A WebSocket pong reports peer progress without an RPC.
            if (access.kind === "tailnet" && performance.now() >= nextProgress) {
              nextProgress = performance.now() + 1000;
              socket.pong();
            }
            return;
          }
        } catch {
          frames.reset();
          throw new RpcError(rpcError.parse, "Invalid JSON transfer");
        }
        const request = requestEnvelope.safeParse(parsed);
        if (!request.success) throw new RpcError(rpcError.invalidRequest, "Invalid JSON-RPC request");
        id = request.data.id;
        const { method, params } = request.data;
        if (!client) {
          const handshake = method === "hello" && authenticate(access, params, peerId);
          if (!handshake) throw new RpcError(rpcError.unauthorized, "Authentication required");
          if (handshake.version !== PROTOCOL_VERSION) {
            throw new RpcError(rpcError.version, `Expected protocol version ${PROTOCOL_VERSION}`);
          }
          if (access.kind === "local" && "token" in handshake && handshake.hostId) {
            const hostId = handshake.hostId;
            socket.off("message", receive);
            socket.pause();
            void access.openPeer(hostId, port).then(peer => {
              if (socket.readyState !== WebSocket.OPEN || peer.socket.readyState !== WebSocket.OPEN) {
                peer.socket.terminate();
                socket.terminate();
                return;
              }
              clearTimeout(authTimer);
              result(socket, id, { version: PROTOCOL_VERSION, instanceId: peer.instanceId, hostId });
              forwardFrames(socket, peer.socket);
              forwardFrames(peer.socket, socket);
              socket.resume();
            }, error => {
              sendError(socket, id, error);
              socket.resume();
              socket.close(1008, "Host unavailable");
            });
            return;
          }
          const base = access.kind === "tailnet" && "mediaPort" in handshake && handshake.mediaPort
            ? `http://127.0.0.1:${handshake.mediaPort}/hosts/${access.identity.id}` : httpOrigin;
          client = options.connect(message => sendFrame(socket, message), base, peerId);
          clearTimeout(authTimer);
          result(socket, id, { version: PROTOCOL_VERSION, instanceId: options.instanceId,
            ...(access.kind === "tailnet" && { hostId: access.identity.id }) });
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
    }
  }

  return {
    server,
    // The remote HTTP parser has no OS listener. Only verified streams enter it.
    receive(socket: Socket, address: string, peerId: string) {
      if (closing || access.kind !== "tailnet" || !peerId) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      verified.set(socket, { address, peerId });
      server.emit("connection", socket);
      socket.resume();
    },
    async close() {
      closing = true;
      for (const socket of connections) socket.destroy();
      for (const socket of wss.clients) {
        if (access.kind === "tailnet") socket.close(1001);
        else socket.terminate();
      }
      await new Promise<void>(resolve => wss.close(() => resolve()));
      if (server.listening) await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

export async function openWebSocket(options: Endpoint & { port: number; access: Extract<Access, {kind: "local"}> }) {
  const rpc = rpcServer(options, options.access);
  try {
    await listen(rpc.server, "127.0.0.1", options.port);
    const bound = rpc.server.address();
    if (!bound || typeof bound === "string") throw new Error("Expected a TCP address");
    return { url: `ws://127.0.0.1:${bound.port}/rpc`, close: rpc.close };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}

export function peerEndpoint(options: Endpoint, identity: HostIdentity, port: number) {
  const { receive, close } = rpcServer(options, { kind: "tailnet", identity, port });
  return { receive, close };
}

// Each authenticated desktop channel owns one peer socket. Forward transport frames
// without buffering or reassembling the potentially much larger logical message.
function forwardFrames(source: WebSocket, destination: WebSocket) {
  let pending = 0;
  source.on("message", (frame, binary) => {
    if (binary || destination.readyState !== WebSocket.OPEN || destination.bufferedAmount > MAX_OUTPUT_BUFFER_BYTES) {
      source.terminate();
      return;
    }
    source.pause();
    pending++;
    destination.send(frame, { binary: false }, error => {
      if (error) source.terminate();
      else if (--pending === 0) source.resume();
    });
  });
  source.once("close", () => destination.terminate());
}

function listen(server: Server, address: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, () => {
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
