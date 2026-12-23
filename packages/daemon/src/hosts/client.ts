import { once } from "node:events";
import { get, request, type IncomingMessage, type RequestListener } from "node:http";
import type { Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { WebSocket } from "ws";
import { MAX_FRAME_BYTES, PROTOCOL_VERSION, rpcError } from "@unimux/daemon-protocol";
import { RpcError } from "../errors.js";
import { authority } from "../transport/websocket.js";
import type { PeerDirectory } from "./peers.js";

// Discovery probes use new connections. Check the stream carrying this
// client's subscriptions separately, just as the mobile gateway does.
function monitorPeer(socket: WebSocket, stream: Socket) {
  let deadline: NodeJS.Timeout | undefined;
  const clear = () => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  const watch = () => {
    const received = stream.bytesRead;
    const queued = socket.bufferedAmount;
    deadline = setTimeout(() => {
      // A pong can sit behind a large transfer or a paused local reader.
      if (socket.isPaused || stream.bytesRead > received || socket.bufferedAmount < queued) watch();
      else socket.terminate();
    }, 5000).unref();
  };
  const heartbeat = setInterval(() => {
    if (deadline || socket.readyState !== WebSocket.OPEN || socket.isPaused) return;
    socket.ping();
    watch();
  }, 15_000).unref();
  socket.on("pong", clear);
  socket.once("close", () => {
    clearInterval(heartbeat);
    clear();
  });
}

export async function connectPeer(peers: PeerDirectory, hostId: string, mediaPort: number) {
  const { address, port, stream, signal } = await peers.resolve(hostId);
  const socket = new WebSocket("ws://" + authority(address, port) + "/rpc", {
    createConnection: () => stream, handshakeTimeout: 4000, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false,
  });
  const close = () => socket.terminate();
  socket.on("error", close);
  signal.addEventListener("abort", close, { once: true });
  socket.once("close", () => signal.removeEventListener("abort", close));
  try {
    const timeout = AbortSignal.timeout(4000);
    if (signal.aborted) throw new Error("Host changed");
    await once(socket, "open", { signal: timeout });
    const response = once(socket, "message", { signal: timeout });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { version: PROTOCOL_VERSION, hostId, mediaPort } }));
    const [frame, binary] = await response;
    const reply = JSON.parse(frame.toString());
    if (binary || reply.jsonrpc !== "2.0" || reply.id !== 0 || reply.result?.hostId !== hostId ||
        reply.result.version !== PROTOCOL_VERSION || typeof reply.result.instanceId !== "string") {
      throw new Error("Host identity mismatch");
    }
    monitorPeer(socket, stream);
    return { socket, instanceId: reply.result.instanceId as string };
  } catch {
    socket.terminate();
    throw new RpcError(rpcError.unavailable, "Host is unavailable or its identity changed.");
  }
}

export async function* readPeerSource(peers: PeerDirectory, hostId: string, ticket: string) {
  const { address, port, stream, signal } = await peers.resolve(hostId);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({ host: address, port, createConnection: () => stream, signal, path: "/source/" + ticket }, resolve).on("error", reject);
  });
  try {
    if (response.statusCode !== 200) throw new Error("Source transfer expired or unavailable.");
    yield* response;
  } finally { response.destroy(); }
}

const mediaHeaders = ["content-type", "content-length", "content-disposition", "content-range",
  "accept-ranges", "cache-control", "access-control-allow-origin"];

// Keep the webview's loopback-only media policy. Never forward an arbitrary URL or request headers.
export function servePeerMedia(peers: PeerDirectory, local: RequestListener): RequestListener {
  return (req, res) => {
    const path = req.url ?? "";
    if (!path.startsWith("/hosts/")) return local(req, res);
    const match = /^\/hosts\/([a-f0-9-]{36})(\/media\/[A-Za-z0-9_-]+\.[a-f0-9]{64}(?:\?download)?|\/html-preview)$/.exec(path);
    if (!match || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end();
      return;
    }
    if (match[2] === "/html-preview") {
      req.url = match[2];
      return local(req, res);
    }
    const fail = () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    };
    void peers.resolve(match[1]!).then(({ address, port, stream, signal }) => {
      if (res.destroyed) { stream.destroy(); return; }
      const upstream = request({
        host: address, port, createConnection: () => stream, signal, path: match[2], method: req.method,
        headers: req.headers.range ? { Range: req.headers.range } : {},
      }, response => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
        for (const key of mediaHeaders) {
          const value = response.headers[key];
          if (value !== undefined) res.setHeader(key, value);
        }
        res.writeHead(response.statusCode ?? 502);
        void pipeline(response, res).catch(fail);
      });
      upstream.on("error", fail);
      res.once("close", () => upstream.destroy());
      upstream.end();
    }).catch(fail);
  };
}
