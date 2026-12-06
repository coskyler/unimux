import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { ClientInspections, ConnectionInspections } from "../src/services/agent/sessions/connections.js";
import type { ConnectionLease } from "../src/services/agent/providers/types.js";
import type { ConnectionGroup } from "@unimux/daemon-protocol";

const scope = { provider: "test", cwd: process.cwd() };

test("panes share in-flight reads, own separate handles and retain only accepted native authentication", async () => {
  let opens = 0, reads = 0, releases = 0;
  let authenticating = false;
  let changed: (() => void) | undefined;
  const delayed = Promise.withResolvers<ConnectionGroup[]>();
  const pool = new ConnectionInspections({ async inspect() {
    opens++;
    return { valid: () => true, async release() { releases++; }, source: {
      async read() { reads++; return delayed.promise; },
      async act() { authenticating = true; return { authorizationUrl: "https://example.test" }; },
      get authenticating() { return authenticating; },
      subscribe(fn) { changed = fn; return () => { changed = undefined; }; },
    } };
  } });
  const a = new ClientInspections(pool, () => {});
  const b = new ClientInspections(pool, () => {});
  const [first, second] = await Promise.all([a.open(scope), b.open(scope)]);
  assert.throws(() => b.get(first.handle));
  const pending = Promise.all([a.get(first.handle).read(), b.get(second.handle).read()]);
  assert.equal(reads, 1);
  delayed.resolve([]);
  await pending;
  await a.get(first.handle).act("notion", "signIn");
  a.dispose();
  b.dispose();
  await setImmediate();
  assert.equal(releases, 0);
  const c = new ClientInspections(pool, () => {});
  const third = await c.open(scope);
  await c.get(third.handle).read();
  assert.equal(opens, 1);
  assert.equal(reads, 2);
  c.dispose();
  authenticating = false;
  changed?.();
  await setImmediate();
  assert.equal(releases, 1);
  await pool.shutdown();
  assert.equal(releases, 1);
});

test("disconnect during initialization disposes the late inspector exactly once", async () => {
  const pending = Promise.withResolvers<ConnectionLease>();
  let disposed = 0;
  const pool = new ConnectionInspections({ inspect: () => pending.promise });
  const socket = new ClientInspections(pool, () => {});
  const open = socket.open(scope);
  socket.dispose();
  pending.resolve({ valid: () => true, async release() { disposed++; }, source: { async read() { return []; }, async act() { return {}; } } });
  await assert.rejects(open, /disconnect/);
  await pool.shutdown();
  assert.equal(disposed, 1);
});

test("draft inspection stays promptless and send shares a saved conversation's in-flight resume", async t => {
  const { SessionManager } = await import("../src/services/agent/sessions/manager.js");
  const { ProviderRegistry } = await import("../src/services/agent/providers/registry.js");
  const { SessionStore } = await import("../src/services/agent/sessions/store.js");
  const store = new SessionStore(":memory:");
  const started = Promise.withResolvers<void>();
  const allowResume = Promise.withResolvers<void>();
  const source = { async read() { return []; }, async act() { return {}; } };
  let opens = 0, turns = 0, drafts = 0;
  const manager = new SessionManager(new ProviderRegistry([{
    id: "test", name: "Test", async probe() { return { available: true }; },
    async inspectDraft() {
      drafts++;
      return { source, valid: () => true, async release() {} };
    },
    async open(config) {
      opens++;
      assert.equal(config.nativeSessionId, "saved");
      started.resolve();
      await allowResume.promise;
      return { closed: false, async connections() { return source; }, async interrupt() {},
        async close() {}, async run() { turns++; return { outcome: "completed" }; } };
    },
  }]), store);
  t.after(async () => { allowResume.resolve(); await manager.shutdown(); store.close(); });
  const empty = await manager.create(scope);
  const preview = await manager.inspect({ sessionId: empty.id });
  assert.equal(drafts, 1);
  assert.equal(opens, 0);
  await preview.release();
  const saved = await manager.create(scope);
  store.setNativeId(saved.id, "saved");
  const inspect = manager.inspect({ sessionId: saved.id });
  await started.promise;
  const admission = manager.send(saved.id, "once", "hello");
  await admission;
  allowResume.resolve();
  const live = await inspect;
  assert.ok(live.valid());
  await t.waitFor(() => assert.equal(turns, 1));
  assert.equal(opens, 1);
  await live.release();
});

test("a failed open can be retried and action revalidation rejects a replaced source", async () => {
  let opens = 0, valid = true, acted = false;
  const pool = new ConnectionInspections({ async inspect() {
    if (++opens === 1) throw new Error("offline");
    return { valid: () => valid, async release() {}, source: {
      async read() { return []; }, async act() { acted = true; return {}; },
    } };
  } });
  const socket = new ClientInspections(pool, () => {});
  await assert.rejects(socket.open(scope), /offline/);
  const {handle} = await socket.open(scope);
  valid = false;
  await assert.rejects(socket.get(handle).act("notion","signIn"), /changed/);
  assert.equal(acted, false);
  socket.dispose();
  await pool.shutdown();
});

test("Claude sign-in targets the native server, survives pending reads, and ends on connected status", async () => {
  const { ClaudeConnections } = await import("../src/services/agent/providers/claude/connections.js");
  let connected = false;
  let requested: unknown;
  const query = {
    async mcpServerStatus() {
      return [{name: "Notion", source: "user", status: connected ? "connected" as const : "needs-auth" as const}];
    },
    async request(payload: unknown) {
      requested = payload;
      return {response: {requiresUserAction: true, authUrl: "https://notion.example.test/auth"}};
    },
  };
  const source = new ClaudeConnections(query);
  const row = (await source.read())[0]!.rows[0]!;
  assert.deepEqual(row.actions, ["signIn"]);
  assert.deepEqual(await source.act(row.id, "signIn", () => true), {authorizationUrl: "https://notion.example.test/auth"});
  assert.deepEqual(requested, {subtype: "mcp_authenticate", serverName: "Notion"});
  assert.equal(source.authenticating, true);
  await assert.rejects(source.act(row.id, "signIn", () => true));
  connected = true;
  assert.equal((await source.read())[0]!.rows[0]!.status, "connected");
  assert.equal(source.authenticating, false);
  source.dispose();
});
