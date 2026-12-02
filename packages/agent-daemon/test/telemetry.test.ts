import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { ContextWindow, McpServer, Observation, SessionTelemetry, SessionSummary } from "@unimux/agent-protocol";
import { Telemetry } from "../src/sessions/telemetry.js";
import { SessionManager } from "../src/sessions/manager.js";
import { SessionStore } from "../src/sessions/store.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { Provider, ProviderSession } from "../src/providers/types.js";
import { startDaemon } from "../src/daemon.js";
import { connect } from "./client.js";

const context: ContextWindow = { used: 5000, max: 100000, model: "model-a", nativeSessionId: "native" };
const servers: McpServer[] = [{ id: "docs", name: "Docs", status: "connected" }];
const runtime = (readers: Partial<ProviderSession> = {}): ProviderSession => ({
  closed: false, async run() { return { outcome: "completed" }; }, async interrupt() {}, async close() {}, ...readers,
});

test("observers share independent reads and retain observations through invalidation, failure and empty results", async t => {
  const mcp = Promise.withResolvers<McpServer[]>();
  let contextReads = 0, mcpReads = 0;
  let readMcp = () => mcp.promise;
  const telemetry = new Telemetry(undefined, () => {});
  telemetry.attach(runtime({ async readContext() { contextReads++; return context; }, readMcp() { mcpReads++; return readMcp(); } }));
  const updates: SessionTelemetry[] = [];
  const stop = telemetry.watch(state => updates.push(state));
  const stopSecond = telemetry.watch(() => {});
  t.after(() => { stop(); stopSecond(); telemetry.detach(); });
  await setImmediate();
  assert.equal(contextReads, 1);
  assert.equal(mcpReads, 1);
  assert.equal(telemetry.snapshot.context.status, "ready");
  assert.equal(telemetry.snapshot.mcp.status, "loading");
  mcp.resolve(servers);
  await setImmediate();
  assert.deepEqual(telemetry.snapshot.mcp.value, servers);

  readMcp = async () => { throw new Error("Temporarily disconnected"); };
  telemetry.invalidate("mcp");
  assert.equal(telemetry.snapshot.mcp.status, "stale");
  assert.deepEqual(telemetry.snapshot.mcp.value, servers);
  await setImmediate();
  assert.equal(telemetry.snapshot.mcp.error, "Temporarily disconnected");
  assert.deepEqual(telemetry.snapshot.mcp.value, servers);

  readMcp = async () => [];
  telemetry.invalidate("mcp");
  await setImmediate();
  assert.equal(telemetry.snapshot.mcp.status, "ready");
  assert.deepEqual(telemetry.snapshot.mcp.value, []);
  assert.ok(updates.every((state, i) => i === 0 || state.revision > updates[i - 1]!.revision));
});

test("notifications during a read coalesce a trailing refresh without deleting the previous inventory", async t => {
  const telemetry = new Telemetry(undefined, () => {});
  const pending = Promise.withResolvers<McpServer[]>();
  let reads = 0;
  telemetry.attach(runtime({ async readMcp() { return ++reads === 2 ? pending.promise : servers; } }));
  const stop = telemetry.watch(() => {});
  t.after(() => { stop(); telemetry.detach(); });
  await setImmediate();
  telemetry.invalidate("mcp");
  await setImmediate();
  telemetry.invalidate("mcp");
  telemetry.invalidate("mcp");
  assert.deepEqual(telemetry.snapshot.mcp.value, servers);
  pending.resolve([]);
  await setImmediate();
  assert.equal(reads, 3);
  assert.deepEqual(telemetry.snapshot.mcp.value, servers);
  assert.equal(telemetry.snapshot.mcp.status, "ready");
});

test("native context updates win over pending reads and retired runtimes cannot publish", async t => {
  const pendingContext = Promise.withResolvers<ContextWindow>();
  const pendingMcp = Promise.withResolvers<McpServer[]>();
  const saved: Observation<ContextWindow>[] = [];
  const telemetry = new Telemetry(undefined, value => saved.push(value));
  telemetry.attach(runtime({ readContext: () => pendingContext.promise, readMcp: () => pendingMcp.promise }));
  const stop = telemetry.watch(() => {});
  t.after(() => { stop(); telemetry.detach(); });
  await setImmediate();
  const latest = { ...context, used: 6000 };
  telemetry.context(latest);
  pendingContext.resolve(context);
  await setImmediate();
  assert.deepEqual(telemetry.snapshot.context.value, latest);
  const oldRuntime = telemetry.snapshot.runtimeId;
  telemetry.detach();
  assert.equal(telemetry.snapshot.context.status, "stale");
  telemetry.attach(runtime({ async readMcp() { return []; } }));
  pendingMcp.resolve(servers);
  await setImmediate();
  assert.notEqual(telemetry.snapshot.runtimeId, oldRuntime);
  assert.deepEqual(telemetry.snapshot.mcp.value, []);
  assert.deepEqual(saved.map(value => value.value), [latest]);
});

test("ending observation stops polling; terminal context can still be captured without a view", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const telemetry = new Telemetry(undefined, () => {});
  telemetry.attach(runtime({ async readContext() { reads++; return context; } }));
  const stop = telemetry.watch(() => {});
  await setImmediate();
  stop();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(reads, 1);
  telemetry.refresh("context", true);
  await setImmediate();
  assert.equal(reads, 2);
  telemetry.detach();
});

test("observation revisions remain increasing after idle session metadata is evicted", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const store = new SessionStore(":memory:");
  const manager = new SessionManager(new ProviderRegistry([{
    id: "fake", name: "Fake", async probe() { return { available: true }; }, async open() { return runtime(); },
  }]), store, { idleTimeoutMs: 10 });
  t.after(async () => { await manager.shutdown(); store.close(); });
  const session = await manager.create({ provider: "fake", cwd: process.cwd() });
  const first = manager.watchTelemetry(session.id, () => {});
  first.stop();
  t.mock.timers.tick(10);
  const second = manager.watchTelemetry(session.id, () => {});
  assert.ok(second.state.revision > first.state.revision);
  second.stop();
});

test("watchers do not create or pin runtimes; context survives daemon restart and stale MCP actions are rejected", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-telemetry-"));
  let opens = 0, closes = 0;
  const provider: Provider = {
    id: "fake", name: "Fake", async probe() { return { available: true }; },
    async open(config) {
      opens++;
      let closed = false;
      return {
        get closed() { return closed; },
        async readMcp() { return servers; },
        async run(_, turn) {
          turn.saveSessionId("native");
          config.onContext?.(context);
          return { outcome: "completed" };
        },
        canReleaseIdle() { return true; },
        async mcpAction() { return {}; },
        async interrupt() {},
        async close() { closed = true; closes++; },
      };
    },
  };
  let daemon = await startDaemon({ dataDir, port: 0 }, [provider], { idleTimeoutMs: 50 });
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  t.after(() => client.close());
  const second = await connect(daemon.discovery);
  t.after(() => second.close());
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { provider: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  await client.rpc("session.telemetry.watch", { sessionId, enabled: true });
  await second.rpc("session.telemetry.watch", { sessionId, enabled: true });
  assert.equal(opens, 0);
  await client.rpc("session.send", { sessionId, clientMessageId: "first", text: "Hello" });
  await t.waitFor(() => assert.equal(client.telemetry.get(sessionId)?.mcp.status, "ready"));
  const runtimeId = client.telemetry.get(sessionId)!.runtimeId;
  await t.waitFor(() => assert.equal(closes, 1));
  await t.waitFor(() => assert.equal(second.telemetry.get(sessionId)?.runtimeId, undefined));
  assert.equal(client.telemetry.get(sessionId)?.context.status, "stale");
  assert.deepEqual(client.telemetry.get(sessionId)?.context.value, context);
  assert.deepEqual(second.telemetry.get(sessionId)?.mcp.value, servers);
  await client.rpc("session.send", { sessionId, clientMessageId: "second", text: "Again" });
  await t.waitFor(() => assert.equal(opens, 2));
  await assert.rejects(client.rpc("session.mcp.action", { sessionId, runtimeId, server: "docs", action: "reconnect" }), /unavailable/);
  await daemon.close();
  daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  const reopened = await connect(daemon.discovery);
  t.after(() => reopened.close());
  const restored = await reopened.rpc<SessionTelemetry>("session.telemetry.watch", { sessionId, enabled: true });
  assert.equal(restored.context.status, "stale");
  assert.deepEqual(restored.context.value, context);
  assert.equal(restored.mcp.value, undefined);
  assert.equal(opens, 2);
});
