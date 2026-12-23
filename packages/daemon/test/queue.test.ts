import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { TurnResult } from "@unimux/daemon-protocol";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import type { Provider, ProviderConfig } from "../src/services/agent/providers/types.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";

async function queueFixture(t: TestContext) {
  const store = new SessionStore(":memory:");
  const first = Promise.withResolvers<TurnResult>();
  const wake = Promise.withResolvers<TurnResult>();
  const opened = Promise.withResolvers<ProviderConfig>();
  const preflight = Promise.withResolvers<void>();
  const runs: string[] = [];
  let active = first;
  const details = { models: [{ id: "model", name: "Model", options: [] }] };
  const provider: Provider = {
    id: "fixture", name: "Fixture", async probe() { return { available: true }; },
    async details() { return details; },
    async open(config) {
      return {
        closed: false, async close() {},
        async interrupt() {
          active.resolve({ outcome: "interrupted" });
        },
        async run(text) {
          opened.resolve(config);
          runs.push(text);
          if (text === "first") return first.promise;
          return { outcome: "completed" };
        },
      };
    },
  };
  const registry = new ProviderRegistry([provider]);
  const manager = new SessionManager(registry, store);
  t.after(async () => {
    first.resolve({ outcome: "interrupted" });
    wake.resolve({ outcome: "interrupted" });
    preflight.resolve();
    await manager.shutdown();
    store.close();
  });
  const { id } = await manager.create({ loginId: "fixture", cwd: process.cwd(), model: "model" });
  await manager.send(id, "one", "first");
  const runtime = await opened.promise;
  const queue = (text: string) => manager.send(id, text, text, undefined, undefined, "queue");
  await queue("second");
  return {
    manager, id, runs, first, wake, queue, preflight,
    stop() { assert.ok(manager.interrupt(id, manager.snapshot(id).activeTurn!.id).accepted); },
    startWake() { active = wake; assert.ok(runtime.openTurn!(() => wake.promise)); },
    delayCatalog(times = Infinity) { t.mock.method(registry, "details", async () => { await preflight.promise; return details; }, { times }); },
  };
}

for (const reason of ["interrupted", "failed"] as const) {
  test(`a provider wake that ends as ${reason} revokes an earlier explicit queue start`, async t => {
    const f = await queueFixture(t);
    f.stop();
    await settle();
    f.delayCatalog();
    const starting = f.manager.startQueued(f.id);
    await settle();
    f.startWake();
    if (reason === "interrupted") f.stop();
    else f.wake.resolve({ outcome: "failed", error: "test" });
    await settle();
    f.preflight.resolve();
    await starting;
    await settle();
    assert.deepEqual(f.runs, ["first"]);
    assert.deepEqual(f.manager.snapshot(f.id).queued?.map(item => item.text), ["second"]);
    await f.manager.startQueued(f.id);
    await settle();
    assert.deepEqual(f.runs, ["first", "second"]);
  });

  test(`a follow-up stays held when the previous turn ends as ${reason} during preflight`, async t => {
    const f = await queueFixture(t);
    f.manager.removeQueued(f.id, "second");
    f.delayCatalog();
    const pending = f.queue("third");
    if (reason === "interrupted") f.stop();
    else f.first.resolve({ outcome: "failed", error: "test" });
    await settle();
    f.preflight.resolve();
    const receipt = await pending;
    assert.deepEqual(await f.queue("third"), receipt);
    await settle();
    assert.deepEqual(f.runs, ["first"]);
    assert.deepEqual(f.manager.snapshot(f.id).queued?.map(item => item.text), ["third"]);
    await f.manager.startQueued(f.id);
    await settle();
    assert.deepEqual(f.runs, ["first", "third"]);
  });

  test(`a provider wake cannot restart a queue held after a ${reason === "interrupted" ? "stopped" : "failed"} turn`, async t => {
    const f = await queueFixture(t);
    if (reason === "interrupted") f.stop();
    else f.first.resolve({ outcome: "failed", error: "test" });
    await settle();
    f.startWake();
    if (reason === "interrupted") await f.queue("third");
    f.wake.resolve({ outcome: "completed" });
    await settle();
    assert.deepEqual(f.runs, ["first"]);
    assert.equal(f.manager.snapshot(f.id).workState, "idle");
    await f.manager.startQueued(f.id);
    await settle();
    assert.deepEqual(f.runs, reason === "interrupted" ? ["first", "second", "third"] : ["first", "second"]);
  });
}

test("a revoked follow-up cannot join an armed queue during a subsequent wake", async t => {
  const f = await queueFixture(t);
  f.manager.removeQueued(f.id, "second");
  f.delayCatalog(1);
  const pending = f.queue("stale");
  f.stop();
  await settle();
  f.startWake();
  await f.queue("fresh");
  f.preflight.resolve();
  await pending;
  f.wake.resolve({ outcome: "completed" });
  await settle();
  assert.deepEqual(f.runs, ["first"]);
  assert.deepEqual(f.manager.snapshot(f.id).queued?.map(item => item.text), ["fresh", "stale"]);
  await f.manager.startQueued(f.id);
  await settle();
  assert.deepEqual(f.runs, ["first", "fresh", "stale"]);
});

test("a deferred follow-up can start normally after successful settlement", async t => {
  const f = await queueFixture(t);
  f.manager.removeQueued(f.id, "second");
  f.delayCatalog();
  const pending = f.queue("third");
  f.first.resolve({ outcome: "completed" });
  await settle();
  f.preflight.resolve();
  await pending;
  await settle();
  assert.deepEqual(f.runs, ["first", "third"]);
});

test("interrupting a wake revokes automatic dispatch already awaiting the catalog", async t => {
  const f = await queueFixture(t);
  f.delayCatalog();
  f.first.resolve({ outcome: "completed" });
  await settle();
  assert.equal(f.manager.snapshot(f.id).workState, "working");
  f.startWake();
  f.stop();
  await settle();
  f.preflight.resolve();
  await settle();
  assert.deepEqual(f.runs, ["first"]);
  assert.equal(f.manager.snapshot(f.id).workState, "idle");
});

test("an explicit start cannot claim a different message after a withdrawal during configuration", async t => {
  const f = await queueFixture(t);
  await f.queue("third");
  f.stop();
  await settle();
  f.delayCatalog();
  const applying = f.manager.configure(f.id, { model: "model" });
  const starting = f.manager.startQueued(f.id);
  f.manager.withdrawQueued(f.id, "second", "withdraw");
  f.preflight.resolve();
  await Promise.all([applying, starting]);
  await settle();
  assert.deepEqual(f.runs, ["first"]);
  assert.deepEqual(f.manager.snapshot(f.id).queued?.map(item => item.text), ["third"]);
});
