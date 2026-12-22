import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import type { ContextWindow, Observation, SessionTelemetry, SessionSummary } from "@unimux/daemon-protocol";
import { Telemetry } from "../src/services/agent/sessions/telemetry.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import type { Provider, ProviderSession } from "../src/services/agent/providers/types.js";
import { hostTest } from "./fixtures/host-test.js";

const context: ContextWindow = { used: 5000, max: 100000, model: "model-a", nativeSessionId: "native" };
const runtime = (readers: Partial<ProviderSession> = {}): ProviderSession => ({
  closed: false, async run() { return { outcome: "completed" }; }, async interrupt() {}, async close() {}, ...readers,
});

test("native context updates win over pending reads and retired runtimes cannot publish", async t => {
  const pendingContext = Promise.withResolvers<ContextWindow>();
  const saved: Observation<ContextWindow>[] = [];
  const telemetry = new Telemetry(undefined, value => saved.push(value));
  telemetry.attach(runtime({ readContext: () => pendingContext.promise }));
  const stop = telemetry.watch(() => {});
  t.after(() => { stop(); telemetry.detach(); });
  await setImmediate();
  const latest = { ...context, used: 6000 };
  telemetry.context(latest);
  pendingContext.resolve(context);
  await setImmediate();
  assert.deepEqual(telemetry.snapshot.context.value, latest);
  telemetry.detach();
  assert.equal(telemetry.snapshot.context.status, "stale");
  telemetry.attach(runtime());
  await setImmediate();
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
  telemetry.refresh(true);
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
  const session = await manager.create({ loginId: "fake", cwd: process.cwd() });
  const first = manager.watchTelemetry(session.id, () => {});
  first.stop();
  t.mock.timers.tick(10);
  const second = manager.watchTelemetry(session.id, () => {});
  assert.ok(second.state.revision > first.state.revision);
  second.stop();
});

hostTest("watchers do not create or pin runtimes; context survives daemon restart", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-telemetry-"));
  let opens = 0, closes = 0;
  const provider: Provider = {
    id: "fake", name: "Fake", async probe() { return { available: true }; },
    async open(config) {
      opens++;
      let closed = false;
      return {
        get closed() { return closed; },
        async run(_, turn) {
          turn.saveSessionId("native");
          config.onContext?.(context);
          return { outcome: "completed" };
        },
        canReleaseIdle() { return true; },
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
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  await client.rpc("session.telemetry.watch", { sessionId, enabled: true });
  await second.rpc("session.telemetry.watch", { sessionId, enabled: true });
  assert.equal(opens, 0);
  await client.rpc("session.send", { sessionId, clientMessageId: "first", text: "Hello" });
  await t.waitFor(() => assert.equal(closes, 1));
  await t.waitFor(() => assert.equal(second.telemetry.get(sessionId)?.context.status, "stale"));
  assert.equal(client.telemetry.get(sessionId)?.context.status, "stale");
  assert.deepEqual(client.telemetry.get(sessionId)?.context.value, context);
  await client.rpc("session.send", { sessionId, clientMessageId: "second", text: "Again" });
  await t.waitFor(() => assert.equal(opens, 2));
  await daemon.close();
  daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  const reopened = await connect(daemon.discovery);
  t.after(() => reopened.close());
  const restored = await reopened.rpc<SessionTelemetry>("session.telemetry.watch", { sessionId, enabled: true });
  assert.equal(restored.context.status, "stale");
  assert.deepEqual(restored.context.value, context);
  assert.equal(opens, 2);
});

hostTest("requested settings follow active live edits but only native evidence updates applied state", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-settings-"));
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let observed: string | undefined;
  let changed: () => void = () => {};
  const provider: Provider = {
    id: "fake", name: "Fake", async probe() { return { available: true }; },
    async details() { return { models: [{ id: "alias", name: "Model", options: [
      { id: "quality", name: "Quality", type: "select", live: true, choices: [{ id: "a", name: "A" }, { id: "b", name: "B" }] },
    ] }] }; },
    async open(config) {
      changed = () => config.onTelemetryChanged?.("metadata");
      return {
        ...runtime(), async configureLive() {},
        appliedSettings() { return observed ? { model: "resolved", options: { quality: observed } } : undefined; },
        async run() { started.resolve(); await finish.promise; return { outcome: "completed" as const }; },
      };
    },
  };
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => { finish.resolve(); await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir,
    model: "alias", options: { quality: "a" } });
  await client.rpc("session.telemetry.watch", { sessionId, enabled: true });
  await client.rpc("session.send", { sessionId, text: "check", clientMessageId: "test" });
  await started.promise;
  const state = () => client.telemetry.get(sessionId)!;
  await t.waitFor(() => assert.deepEqual(state()?.requestedSettings, { model: "alias", options: { quality: "a" } }));
  assert.equal(state().appliedSettings, undefined);
  observed = "a";
  changed();
  await client.rpc("session.configure", { sessionId, settings: { options: { quality: "b" } } });
  await t.waitFor(() => assert.deepEqual(state().requestedSettings, { model: "alias", options: { quality: "b" } }));
  assert.deepEqual(state().appliedSettings, { model: "resolved", options: { quality: "a" } });
  observed = "b";
  changed();
  await t.waitFor(() => assert.deepEqual(state().appliedSettings, { model: "resolved", options: { quality: "b" } }));
  finish.resolve();
  await t.waitFor(() => assert.equal(state().requestedSettings, undefined));
});

test("replacing a runtime clears its applied settings without changing the pending request", () => {
  const telemetry = new Telemetry(undefined, () => {});
  telemetry.attach(runtime({ appliedSettings: () => ({ model: "previous" }) }));
  telemetry.metadata({ model: "requested" });
  assert.deepEqual(telemetry.snapshot.appliedSettings, { model: "previous" });
  telemetry.attach(runtime());
  assert.equal(telemetry.snapshot.appliedSettings, undefined);
  assert.deepEqual(telemetry.snapshot.requestedSettings, { model: "requested" });
  telemetry.detach();
});
