import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderOption } from "@unimux/daemon-protocol";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import type { Provider } from "../src/services/agent/providers/types.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";

const speed: ProviderOption = { id: "speed", type: "select", name: "Speed",
  choices: [{ id: "normal", name: "Normal" }, { id: "old", name: "Old" }] };
const reduced: ProviderOption = { ...speed, choices: speed.choices.slice(0, 1) };
const extra: ProviderOption = { id: "extra", type: "toggle", name: "Extra" };

function managerFor(store: SessionStore, options: ProviderOption[], run: () => Promise<void>) {
  const provider: Provider = {
    id: "fixture", name: "Fixture", async probe() { return { available: true }; },
    async details() { return { models: [{ id: "m", name: "Model", options }] }; },
    async open() { return {
      closed: false, async close() {}, async interrupt() {},
      async run() { await run(); return { outcome: "completed" }; },
    }; },
  };
  return new SessionManager(new ProviderRegistry([provider]), store);
}

test("restored choices are validated before sending and a removed control clears on the next edit", async t => {
  const store = new SessionStore(":memory:");
  const original = managerFor(store, [speed, extra], async () => {});
  const { id } = await original.create({ loginId: "fixture", cwd: process.cwd(), model: "m", options: { speed: "old", extra: true } });
  await original.shutdown();
  let calls = 0;
  const manager = managerFor(store, [reduced], async () => { calls++; });
  t.after(async () => { await manager.shutdown(); store.close(); });
  await assert.rejects(manager.send(id, "retry", "hello"), /Unsupported speed/);
  assert.equal(store.receipt(id, "retry"), undefined);
  assert.equal(calls, 0);
  await assert.rejects(manager.configure(id, { options: { extra: false } }), /Unsupported/);
  await assert.rejects(manager.configure(id, { options: { speed: "old" } }), /Unsupported speed/);
  const fixed = await manager.configure(id, { options: { speed: "normal" } });
  assert.deepEqual(fixed.options, { speed: "normal" });
  await manager.send(id, "retry", "hello");
  await t.waitFor(() => assert.equal(calls, 1));
});

test("queued sends validate at dispatch, preserve receipts and remain recoverable after a catalog change", async t => {
  const store = new SessionStore(":memory:");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = managerFor(store, [speed], async () => { started.resolve(); await release.promise; });
  const { id } = await original.create({ loginId: "fixture", cwd: process.cwd(), model: "m", options: { speed: "old" } });
  const first = await original.send(id, "first", "one");
  await started.promise;
  await original.send(id, "second", "two", undefined, undefined, "queue");
  const stopping = original.shutdown();
  release.resolve();
  await stopping;
  const manager = managerFor(store, [reduced], async () => {});
  t.after(async () => { await manager.shutdown(); store.close(); });
  assert.deepEqual(await manager.send(id, "first", "one"), first);
  await assert.rejects(manager.startQueued(id), /Unsupported speed/);
  assert.equal(store.queueHeadId(id), "second");
  await manager.configure(id, { options: { speed: "normal" } });
  await manager.startQueued(id);
  assert.equal(store.queued(id).length, 0);
});

test("independent edits never replace a stale permission selection with a preset", async t => {
  const permissions: ProviderOption = { ...speed, id: "permissions", name: "Permissions", role: "permissions" };
  const store = new SessionStore(":memory:");
  const first = managerFor(store, [speed, permissions], async () => {});
  const { id } = await first.create({ loginId: "fixture", cwd: process.cwd(), model: "m", options: { permissions: "old" } });
  await first.shutdown();
  const manager = managerFor(store, [speed, { ...permissions, choices: [{ id: "full", name: "Full" }], defaultValue: "full" }], async () => {});
  t.after(async () => { await manager.shutdown(); store.close(); });
  const edited = await manager.configure(id, { options: { speed: "normal" } });
  assert.deepEqual(edited.options, { permissions: "old", speed: "normal" });
  await assert.rejects(manager.send(id, "one", "hello"), /Unsupported permissions/);
});
