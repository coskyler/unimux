import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { messageFrames, MessageFrames } from "@unimux/daemon-protocol";
import type { QuotaWindow, SessionEvent, SessionListEntry, SessionTelemetry } from "@unimux/daemon-protocol";
import type { Discovery } from "../src/transport/auth.js";

export function connect(discovery: Discovery, hostId?: string) {
  return connectTo(discovery.url, { token: discovery.token, version: discovery.version, hostId });
}

export async function connectTo(url: string, hello: object, origin?: string) {
  const socket = new WebSocket(url, { origin });
  await once(socket, "open");
  const events: SessionEvent[] = [];
  const changes: SessionListEntry[] = [];
  const telemetry = new Map<string, SessionTelemetry>();
  const quotas = new Map<string, QuotaWindow[]>();
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let id = 0;

  const frames = new MessageFrames();
  socket.on("message", (data) => {
    const value = frames.accept(data.toString()) as any;
    if (value === undefined) return;
    if (value.method === "session.event") {
      events.push(value.params as SessionEvent);
    } else if (value.method === "sessions.changed") {
      changes.push(value.params);
    } else if (value.method === "session.telemetry.changed") {
      telemetry.set(value.params.sessionId, value.params.state);
    } else if (value.method === "login.usage.changed") {
      quotas.set(value.params.loginId, value.params.windows);
    } else {
      const handler = pending.get(value.id);
      pending.delete(value.id);
      if (value.error) handler?.reject(new Error(value.error.message));
      else handler?.resolve(value.result);
    }
  });
  socket.on("close", () => {
    for (const handler of pending.values()) handler.reject(new Error("Socket closed"));
    pending.clear();
  });

  function rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
    const requestId = ++id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 10_000);
      pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      for (const frame of messageFrames(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }))) socket.send(frame);
    });
  }

  async function event<T extends SessionEvent>(match: (event: SessionEvent) => event is T, timeout?: number): Promise<T>;
  async function event(match: (event: SessionEvent) => boolean, timeout?: number): Promise<SessionEvent>;
  async function event(match: (event: SessionEvent) => boolean, timeout = 5000): Promise<SessionEvent> {
    const started = Date.now();
    do {
      const found = events.find(match);
      if (found) return found;
      await delay(10);
    } while (Date.now() - started < timeout);
    throw new Error(`Event not received: ${events.map(({ type }) => type).join(", ")}`);
  }

  try { await rpc("hello", hello); }
  catch (error) { socket.terminate(); throw error; }
  return { socket, rpc, events, event, changes, quotas, telemetry, close: () => socket.terminate() };
}
