import { expect, test } from "@playwright/test";
import type { SessionTelemetry } from "@unimux/agent-protocol";
import { AgentClient } from "../src/agentClient/client";
import type { AgentTransport } from "../src/agentClient/transport";

const snapshot = (revision: number): SessionTelemetry => ({
  revision, runtimeId: "runtime", context: { status: "ready", value: { used: revision * 1000, max: 100000 } },
  mcp: { status: "ready", value: [{ id: "docs", name: "Docs", status: "connected" }] },
});

function fixture() {
  let receive: (frame: string) => void = () => {};
  let close: () => void = () => {};
  let state = snapshot(1);
  const calls: { id: number; method: string; params: { enabled?: boolean } }[] = [];
  const pending: number[] = [];
  let delay = false;
  const respond = (id: number, result: unknown) => receive(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const transport: AgentTransport = {
    async connect(onFrame, onClose) {
      receive = onFrame;
      close = onClose;
      return {
        close() {},
        async send(frame) {
          const call = JSON.parse(frame);
          calls.push(call);
          if (call.method === "session.telemetry.watch" && call.params.enabled) {
            if (delay) pending.push(call.id);
            else respond(call.id, state);
          } else respond(call.id, null);
        },
      };
    },
    async homeDirectory() { return "/home"; }, async chooseDirectory() { return null; },
    async chooseAttachments() { return []; }, async openExternalLink() {}, async openSignInPage() {},
  };
  const client = new AgentClient(transport);
  const release = client.retain();
  return {
    client, release, calls,
    disconnect: () => close(),
    delayWatch: () => { delay = true; },
    respondWatch: (value: SessionTelemetry) => { for (const id of pending.splice(0)) respond(id, value); },
    setSnapshot: (value: SessionTelemetry) => { state = value; },
    notify(value: SessionTelemetry) {
      receive(JSON.stringify({ jsonrpc: "2.0", method: "session.telemetry.changed", params: { sessionId: "session", state: value } }));
    },
  };
}

test("multiple panes share one telemetry subscription and release it after the last observer", async () => {
  const daemon = fixture();
  try {
    await expect.poll(() => daemon.client.getConnection().phase).toBe("ready");
    let firstUpdates = 0, secondUpdates = 0;
    const first = daemon.client.watchTelemetry("session", () => firstUpdates++);
    const second = daemon.client.watchTelemetry("session", () => secondUpdates++);
    await expect.poll(() => daemon.client.getTelemetry("session")?.revision).toBe(1);
    expect(daemon.calls.filter(call => call.params.enabled)).toHaveLength(1);
    daemon.notify(snapshot(2));
    expect(firstUpdates).toBeGreaterThan(0);
    expect(secondUpdates).toBeGreaterThan(0);
    first();
    expect(daemon.calls.filter(call => call.params.enabled === false)).toHaveLength(0);
    second();
    expect(daemon.calls.filter(call => call.params.enabled === false)).toHaveLength(1);
  } finally { daemon.release(); }
});

test("a newer notification wins over the initial snapshot and out-of-order updates", async () => {
  const daemon = fixture();
  let stop = () => {};
  try {
    await expect.poll(() => daemon.client.getConnection().phase).toBe("ready");
    daemon.delayWatch();
    stop = daemon.client.watchTelemetry("session", () => {});
    daemon.notify(snapshot(5));
    daemon.respondWatch(snapshot(3));
    await expect.poll(() => daemon.client.getTelemetry("session")?.revision).toBe(5);
    daemon.notify(snapshot(4));
    expect(daemon.client.getTelemetry("session")?.revision).toBe(5);
  } finally { stop(); daemon.release(); }
});

test("reconnecting retains stale observations and accepts a new daemon's lower revision", async () => {
  const daemon = fixture();
  let stop = () => {};
  try {
    await expect.poll(() => daemon.client.getConnection().phase).toBe("ready");
    stop = daemon.client.watchTelemetry("session", () => {});
    await expect.poll(() => daemon.client.getTelemetry("session")?.revision).toBe(1);
    daemon.notify(snapshot(20));
    daemon.disconnect();
    const stale = daemon.client.getTelemetry("session")!;
    expect(stale.context.value?.used).toBe(20000);
    expect(stale.context.status).toBe("stale");
    expect(stale.mcp.value?.[0]?.name).toBe("Docs");
    expect(stale.mcp.status).toBe("unavailable");
    expect(stale.runtimeId).toBeUndefined();
    daemon.setSnapshot(snapshot(0));
    daemon.client.retry();
    await expect.poll(() => daemon.client.getTelemetry("session")?.revision).toBe(0);
    expect(daemon.calls.filter(call => call.params.enabled)).toHaveLength(2);
  } finally { stop(); daemon.release(); }
});
