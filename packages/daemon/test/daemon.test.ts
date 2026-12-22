import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import type { ConversationItem, SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import { AttachmentStore } from "../src/services/agent/sessions/attachments.js";
import { hostTest } from "./fixtures/host-test.js";
import { startDaemon } from "../src/daemon.js";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import type { Provider } from "../src/services/agent/providers/types.js";

function fakeProvider(opens: (string | undefined)[]): Provider {
  return {
    id: "fake",
    name: "Fake",
    async probe() { return { available: true }; },
    async open(config) {
      opens.push(config.nativeSessionId);
      let closed = false;
      return {
        get closed() { return closed; },
        async run(text, turn) {
          turn.saveSessionId(config.nativeSessionId ?? "native-session");
          const long = text === "long output";
          turn.update({ type: "message.delta", itemId: "reply", delta: long
            ? "x".repeat(128 * 1024 - 1) + "😀 after the limit" : "Before approval. " });
          if (long) turn.update({ type: "message.delta", itemId: "reply", delta: "another dropped chunk" });
          const response = await turn.request({
            kind: "approval", title: "Run a command?",
            choices: [{ id: "yes", label: "Yes", effect: "allow", scope: "once" }, { id: "no", label: "No", effect: "deny" }],
          });
          if ("cancel" in response) return { outcome: "interrupted" };
          turn.update({ type: "tool.updated", itemId: "tool", name: "command", status: "completed" });
          turn.update({ type: "message.delta", itemId: "reply", delta: text });
          turn.update({ type: "message.completed", itemId: "reply" });
          return { outcome: "completed" };
        },
        async interrupt() {},
        async close() { closed = true; },
      };
    },
  };
}

test("prompt admission waits for configuration and propagates a rejected selection", async t => {
  const store = new SessionStore(":memory:");
  const provider = fakeProvider([]);
  const models: (string | undefined)[] = [];
  provider.open = async () => ({
    closed: false, async close() {}, async interrupt() {},
    async run(_, turn) { models.push(turn.settings?.model); return { outcome: "completed" }; },
  });
  const registry = new ProviderRegistry([provider]);
  const manager = new SessionManager(registry, store);
  t.after(async () => { await manager.shutdown(); store.close(); });
  const { id } = await manager.create({ loginId: "fake", cwd: process.cwd() });
  const release = Promise.withResolvers<void>();
  t.mock.method(registry, "details", async () => {
    await release.promise;
    return { models: [{ id: "new", label: "New", options: [] }] };
  });
  const change = manager.configure(id, { model: "new" });
  const send = manager.send(id, "first", "Hello");
  await delay(0);
  assert.ok(!store.receipt(id, "first"));
  release.resolve();
  await Promise.all([change, send]);
  await delay(0);
  assert.deepEqual(models, ["new"]);
  const invalid = manager.configure(id, { model: "missing" });
  await Promise.all([assert.rejects(invalid, /Unsupported model/),
    assert.rejects(manager.send(id, "second", "Hello"), /Unsupported model/)]);
  assert.ok(!store.receipt(id, "second"));
});

test("windows share account probes and only the initiating client opens the browser", async () => {
  const provider = fakeProvider([]);
  let checks = 0;
  const finish = Promise.withResolvers<void>();
  provider.auth = async input => {
    if (input.action === "start") {
      await finish.promise;
      return { status: "signing_in", openBrowser: true };
    }
    checks++;
    return { status: "signed_out" };
  };
  const registry = new ProviderRegistry([provider]);
  const changes: string[] = [];
  registry.onAuth((_, state) => changes.push(state.status));
  const status = () => registry.auth(provider.id, { action: "status" });
  await Promise.all([status(), status()]);
  await status();
  assert.equal(checks, 1);
  const start = registry.auth(provider.id, { action: "start" });
  const watching = status();
  finish.resolve();
  assert.deepEqual(await start, { status: "signing_in", openBrowser: true });
  assert.deepEqual(await watching, { status: "signing_in" });
  await status();
  registry.expireAuth(provider.id);
  await status();
  assert.equal(checks, 3);
  assert.deepEqual(changes, ["signed_out", "signing_in", "signed_out"]);
});

hostTest("list watches share host read state without following transcripts or swallowing later results", async (t, { startDaemon, connect, control }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-read-"));
  const provider = fakeProvider([]);
  let daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const desktop = await control(daemon.discovery);
  const phone = await connect(daemon.discovery);
  const session = { sessionId: "shared" };
  const list = async (client: typeof desktop) => (await client.rpc<typeof phone.changes>("sessions.list"))[0]!;
  await phone.rpc("sessions.watch", { enabled: true });
  const summary = await desktop.rpc<SessionSummary>("session.create", { ...session, loginId: "fake", cwd: dataDir });
  const first = await list(phone);
  assert.deepEqual(first, { ...summary, workState: "idle", unread: false });
  assert.deepEqual(phone.changes.at(-1), first);
  await desktop.rpc("session.subscribe", session);
  await desktop.rpc("session.send", { ...session, text: "hello", clientMessageId: "one" });
  const request = await desktop.event(e => e.type === "request.opened");
  const waiting = await list(phone);
  assert.equal(waiting.workState, "waiting");
  assert.equal(waiting.unread, true);
  assert.ok(phone.changes.some(entry => entry.workState === "working" && !entry.unread));
  assert.deepEqual(phone.changes.at(-1), waiting);
  assert.equal(phone.events.length, 0);
  const view = await desktop.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal((await list(phone)).unread, true, "background subscriptions do not read a chat");
  await desktop.rpc("session.markRead", { ...session, through: request.sequence });
  assert.equal((await list(phone)).unread, false);
  assert.equal(phone.changes.at(-1)?.unread, false);
  await desktop.rpc("session.respond", { ...session, requestId: view.pendingRequests[0]!.id, response: { choice: "yes" } });
  const done = await desktop.event(e => e.type === "session.status" && e.outcome === "completed");
  const completed = await list(phone);
  assert.equal(completed.workState, "idle");
  assert.equal(completed.unread, true);
  assert.deepEqual(phone.changes.at(-1), completed);
  assert.equal(phone.events.length, 0);
  assert.equal(desktop.changes.length, 0);
  await phone.rpc("session.markRead", { ...session, through: done.sequence + 100 });
  await phone.rpc("session.markRead", { ...session, through: request.sequence });
  assert.equal((await list(desktop)).unread, true);
  await phone.rpc("sessions.watch", { enabled: false });
  const count = phone.changes.length;
  await desktop.rpc("session.create", { sessionId: "other", loginId: "fake", cwd: dataDir });
  await list(phone);
  assert.equal(phone.changes.length, count);
  await daemon.close();
  daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  const reader = await connect(daemon.discovery);
  const shared = async (client: typeof desktop) =>
    (await client.rpc<typeof phone.changes>("sessions.list")).find(entry => entry.id === session.sessionId);
  assert.deepEqual(await shared(reader), completed);
  await reader.rpc("session.markRead", { ...session, through: done.sequence });
  assert.deepEqual(await shared(await control(daemon.discovery)), { ...completed, unread: false });
  const same = await reader.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal(same.latestFinishedTurn?.sequence, done.sequence);
  assert.equal(same.sequence, done.sequence);
  await daemon.close();
  daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  assert.deepEqual(await shared(await connect(daemon.discovery)), { ...completed, unread: false });
});

hostTest("pages a large session catalog without disconnecting the client", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-catalog-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [fakeProvider([])]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const db = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  const timestamp = "2026-01-01T00:00:00.000Z";
  try {
    db.prepare(`WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<22000)
      INSERT INTO sessions (id, provider, cwd, status, sequence, created_at, updated_at) SELECT printf('%036d', n), 'fake', ?, 'idle', 0, ?, ? FROM rows`)
      .run(dataDir, timestamp, timestamp);
  } finally {
    db.close();
  }

  const client = await connect(daemon.discovery);
  assert.equal((await client.rpc<SessionSummary[]>("sessions.list")).length, 22000);
  const first = await client.rpc<SessionSummary[]>("sessions.list", { limit: 2 });
  assert.deepEqual(first.map(({ id }) => Number(id)), [22000, 21999]);
  const cursor = first.at(-1);
  assert.ok(cursor);
  const { id, createdAt } = cursor;
  const next = await client.rpc<SessionSummary[]>("sessions.list", { limit: 2, before: { id, createdAt } });
  assert.deepEqual(next.map(({ id }) => Number(id)), [21998, 21997]);
  const oldest = "1".padStart(36, "0");
  assert.deepEqual(await client.rpc("sessions.list", { limit: 2, before: { id: oldest, createdAt } }), []);
});

hostTest("commits an interrupted turn once after SQLite contention clears during close", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-settlement-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [fakeProvider([])]);
  const blocker = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  t.after(async () => {
    blocker.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (clientMessageId: string) =>
    client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text: clientMessageId });
  const { turnId } = await send("first");
  await client.event((event) => event.type === "request.opened");
  blocker.exec("BEGIN IMMEDIATE");
  let closing: Promise<SessionSummary>;
  try {
    const stopped = await client.rpc("session.interrupt", { sessionId, turnId });
    assert.deepEqual(stopped, { accepted: true });
    await client.event((event) => event.type === "turn.settlementPending");
    const pending = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
    assert.equal(pending.settlementPending, true);
    assert.equal(pending.session.turnId, turnId);
    assert.equal(pending.pendingRequests.length, 0);
    assert.equal(pending.timeline.filter((item): item is Extract<typeof item,{type:"message.assistant"}> => item.type === "message.assistant" && !!item.streaming).length, 1);
    assert.ok(!pending.timeline.some((event) => event.type === "message.assistant" && !event.streaming));
    assert.deepEqual(await send("first"), { turnId });
    await assert.rejects(send("second"), /waiting for durable storage/);
    closing = client.rpc<SessionSummary>("session.close", { sessionId });
    await delay(40);
  } finally {
    blocker.exec("ROLLBACK");
  }
  assert.equal((await closing).status, "closed");
  assert.equal((await client.rpc<SessionSummary>("session.reopen", { sessionId })).status, "idle");
  const reopened = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(reopened.settlementPending, undefined);
  assert.equal(reopened.timeline.filter((event) => event.type === "message.assistant" && event.turnId === turnId).length, 1);
  assert.equal(reopened.timeline.filter((event) => event.type === "session.status" && event.outcome === "interrupted").length, 1);
  await send("second");
});

hostTest("shutdown persists staged text and its outcome after a transient write lock", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-shutdown-lock-"));
  const emit = Promise.withResolvers<void>();
  const provider: Provider = {
    ...fakeProvider([]),
    async open() {
      return {
        closed: false, async close() {}, async interrupt() {},
        async run(_, turn) {
          await emit.promise;
          turn.update({ type: "message.delta", itemId: "reply", delta: "staged during lock" });
          return { outcome: "completed" };
        },
      };
    },
  };
  const config = { dataDir, port: 0 };
  let daemon = await startDaemon(config, [provider]);
  const blocker = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  t.after(async () => {
    blocker.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "first", text: "one" });
  blocker.exec("BEGIN IMMEDIATE");
  emit.resolve();
  await client.event(e => e.type === "turn.settlementPending");
  const closing = daemon.close();
  try { await delay(50); }
  finally { blocker.exec("ROLLBACK"); }
  await closing;
  daemon = await startDaemon(config, [provider]);
  const reader = await connect(daemon.discovery);
  const snapshot = await reader.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.ok(snapshot.timeline.some(e => e.type === "message.assistant" && e.text === "staged during lock"));
  assert.ok(snapshot.timeline.some(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed"));
});

test("shutdown reports an unflushed item even when no foreground turn owns it", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-shutdown-flush-"));
  const path = join(dataDir, "sessions.sqlite");
  const store = new SessionStore(path);
  const blocker = new DatabaseSync(path);
  t.after(async () => { blocker.close(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const manager = new SessionManager(new ProviderRegistry([fakeProvider([])]), store, { settlementRetryMs: 0 });
  const { id: sessionId } = await manager.create({ loginId: "fake", cwd: dataDir });
  const at = new Date().toISOString();
  store.stage({ type: "background.updated", sessionId, sequence: 1, at, turnId: null,
    work: { id: "task", kind: "command", status: "completed", startedAt: at, title: "Finished task" } });
  blocker.exec("BEGIN IMMEDIATE");
  try { await assert.rejects(manager.shutdown(), /database is locked/); }
  finally { blocker.exec("ROLLBACK"); }
  await manager.shutdown();
  assert.equal(blocker.prepare("SELECT revision FROM conversation_items WHERE session_id=?").get(sessionId)?.revision, 1);
});

hostTest("accepting Stop while saving native media holds queued prompts", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-stop-media-"));
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(AttachmentStore.prototype, "media", async () => {
    saving.resolve();
    await release.promise;
    return { id: "saved", name: "native.png", mimeType: "image/png", size: 1 };
  });
  const runs: string[] = [];
  const provider: Provider = {
    ...fakeProvider([]),
    async open() {
      return {
        closed: false, async close() {}, async interrupt() {},
        async run(text, turn) {
          runs.push(text);
          turn.update({ type: "media.output", itemId: "native", source: { data: "AA==", mimeType: "image/png" } });
          return { outcome: "completed" };
        },
      };
    },
  };
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => {
    release.resolve();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "first", text: "first" });
  await saving.promise;
  await client.rpc("session.send", { sessionId, clientMessageId: "next", text: "next", delivery: "queue" });
  assert.deepEqual(await client.rpc("session.interrupt", { sessionId, turnId }), { accepted: true });
  release.resolve();
  const settled = await client.event(e => e.type === "session.status" && e.turnId === turnId && !!e.outcome);
  assert.ok(settled.type === "session.status" && settled.outcome === "interrupted");
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(runs, ["first"]);
  assert.equal(snapshot.queued?.[0]?.clientMessageId, "next");
  assert.ok(snapshot.timeline.some(e => e.type === "tool.updated" && e.status === "completed" && e.attachments?.length === 1));
});

hostTest("a new prompt retries the previous settlement after the automatic retry window", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-settlement-retry-"));
  const storeReady = Promise.withResolvers<void>();
  const providerDone = Promise.withResolvers<void>();
  let runs = 0;
  const provider: Provider = {
    id: "fake", name: "Fake", async probe() { return { available: true }; },
    async open() {
      return {
        closed: false, async close() {}, async interrupt() {},
        async run(_text, turn) {
          turn.update({ type: "message.delta", itemId: "reply", delta: `reply ${++runs}` });
          storeReady.resolve();
          await providerDone.promise;
          return { outcome: "completed" };
        },
      };
    },
  };
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider], { settlementRetryMs: 0 });
  const blocker = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  t.after(async () => {
    providerDone.resolve();
    blocker.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
  const first = await send("first");
  await storeReady.promise;
  blocker.exec("BEGIN IMMEDIATE");
  try {
    providerDone.resolve();
    await client.event((event) => event.type === "turn.settlementPending");
    await assert.rejects(send("second"), /waiting for durable storage/);
  } finally {
    blocker.exec("ROLLBACK");
  }
  const second = await send("second");
  const settled = await client.event((event) =>
    event.type === "session.status" && event.turnId === second.turnId && event.outcome === "completed");
  assert.ok(client.events.some((event) => event.type === "session.status" && event.turnId === first.turnId &&
    event.outcome === "completed" && event.sequence < settled.sequence));
  assert.deepEqual(client.events.flatMap((event) => event.type === "message.assistant" ? [event.text] : []),
    ["reply 1", "reply 2"]);
});

hostTest("authenticates, reconnects to pending work, deduplicates prompts, and resumes saved sessions", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-daemon-"));
  const opens: (string | undefined)[] = [];
  const providers = [fakeProvider(opens)];
  const config = { dataDir, port: 0 };
  const daemon = await startDaemon(config, providers);
  let restarted: Awaited<ReturnType<typeof startDaemon>> | undefined;
  t.after(async () => {
    await restarted?.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal(JSON.parse(await readFile(daemon.discoveryPath, "utf8")).instanceId, daemon.discovery.instanceId);
  await assert.rejects(startDaemon(config, providers), /daemon lock/);

  const blocked = new WebSocket(daemon.discovery.url);
  await once(blocked, "open");
  const blockedReply = once(blocked, "message");
  blocked.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sessions.list" }));
  assert.equal(JSON.parse(String((await blockedReply)[0])).error.code, -32001);
  await once(blocked, "close");

  const first = await connect(daemon.discovery);
  const { id } = await first.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  const session = { sessionId: id };
  await first.rpc("session.subscribe", session);
  const prompt = { ...session, clientMessageId: "original", text: "Finish." };
  const turn = await first.rpc<{ turnId: string }>("session.send", prompt);
  await first.event(({ type }) => type === "request.opened");
  const opening = await first.event(({ type }) => type === "message.delta");
  first.close();

  const second = await connect(daemon.discovery);
  const snapshot = await second.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal(snapshot.session.status, "waiting");
  assert.equal(snapshot.timeline.filter((item): item is Extract<typeof item,{type:"message.assistant"}> => item.type === "message.assistant" && !!item.streaming)[0]?.text, "Before approval. ");
  assert.equal(snapshot.timeline.filter((item): item is Extract<typeof item,{type:"message.assistant"}> => item.type === "message.assistant" && !!item.streaming)[0]?.startSequence, opening.sequence);
  assert.equal(snapshot.timeline.filter((item): item is Extract<typeof item,{type:"message.assistant"}> => item.type === "message.assistant" && !!item.streaming)[0]?.startedAt, opening.at);
  const requestId = snapshot.pendingRequests[0]?.id;
  assert.ok(requestId);
  assert.deepEqual(await second.rpc("session.send", prompt), turn);
  await assert.rejects(second.rpc("session.send", { ...prompt, text: "different" }), /different prompt/);
  await assert.rejects(second.rpc("session.respond", { ...session, requestId, response: { choice: "bad" } }), /offered/);
  await second.rpc("session.respond", { ...session, requestId, response: { choice: "yes" } });
  await second.event((event) => event.type === "session.status" && event.outcome === "completed");
  const completion = await second.event((event) => event.type === "message.assistant");
  assert.ok(completion.type === "message.assistant");
  assert.equal(completion.startSequence, opening.sequence);
  assert.equal(completion.startedAt, opening.at);
  assert.ok(second.events.some((event) => event.type === "tool.updated" &&
    completion.startSequence < event.sequence && event.sequence < completion.sequence));
  assert.ok(second.events.every((event, index, events) => event.sequence > (events[index - 1]?.sequence ?? snapshot.sequence)));
  await daemon.close();

  // Represent an assistant item written by an earlier daemon with the same schema.
  const legacy = new DatabaseSync(join(dataDir, "sessions.sqlite"));
  try {
    legacy.exec(`BEGIN;
      CREATE TABLE timeline (session_id TEXT NOT NULL, sequence INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(session_id,sequence));
      INSERT INTO timeline SELECT session_id, sequence, json_remove(item, '$.id', '$.revision', '$.startSequence', '$.startedAt') FROM conversation_items;
      DROP TABLE conversation_items;
      PRAGMA user_version=1;
      COMMIT;`);
  } finally {
    legacy.close();
  }
  restarted = await startDaemon(config, providers);
  const third = await connect(restarted.discovery);
  const history = await third.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal(history.session.status, "idle");
  assert.ok(history.timeline.some((event) => event.type === "message.assistant" &&
    event.text === "Before approval. Finish." && event.startSequence === opening.sequence));
  assert.ok(history.timeline.findIndex(({ type }) => type === "message.assistant") <
    history.timeline.findIndex(({ type }) => type === "tool.updated"));
  assert.deepEqual(await third.rpc("session.send", prompt), turn);
  assert.equal(opens.length, 1);

  const next = await third.rpc<{ turnId: string }>("session.send", { ...prompt, clientMessageId: "new" });
  await third.event(({ type }) => type === "request.opened");
  assert.deepEqual(await third.rpc("session.interrupt", { ...session, turnId: next.turnId }), { accepted: true });
  await third.event((event) => event.type === "session.status" && event.outcome === "interrupted");
  assert.deepEqual(opens, [undefined, "native-session"]);
  assert.equal((await third.rpc<SessionSummary>("session.close", session)).status, "closed");
  assert.equal((await third.rpc<SessionSummary>("session.reopen", session)).status, "idle");
});

hostTest("preserves full deferred output through reconnect and settlement", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-output-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [fakeProvider([])]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", {
    sessionId, clientMessageId: "long", text: "long output",
  });
  await client.event(({ type }) => type === "request.opened");
  assert.ok(client.events.some(event => event.type === "conversation.item" && event.item.deferred));
  assert.ok(!client.events.some(event => event.type === "turn.outputTruncated"));
  client.close();

  const reconnected = await connect(daemon.discovery);
  const snapshot = await reconnected.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  const partial = snapshot.timeline.find(item=>item.type==="message.assistant" && item.streaming);
  assert.ok(partial?.deferred);
  const expected = "x".repeat(128 * 1024 - 1) + "😀 after the limitanother dropped chunk";
  const read = async (item: ConversationItem) => {
    const parts: Buffer[] = [];
    let offset = 0, size = 0;
    do {
      const page = await reconnected.rpc<{size:number;data:string}>("session.item.read",{sessionId,itemId:item.id,revision:item.revision,offset});
      size = page.size;
      const bytes = Buffer.from(page.data,"base64");
      parts.push(bytes); offset += bytes.length;
    } while (offset < size);
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  };
  assert.equal((await read(partial)).text,expected);
  const streamPage = (offset: number) => reconnected.rpc<{text: string; length: number}>("session.item.text", {
    sessionId, itemId: partial.id, revision: partial.sequence, offset,
  });
  const start = await streamPage(0);
  assert.ok(start.text.length > 0 && start.text.length < expected.length);
  assert.equal(start.length, expected.length);
  assert.equal(start.text, expected.slice(0, start.text.length));
  assert.deepEqual(await streamPage(128 * 1024 - 1), {text: "😀 after the limitanother dropped chunk", length: expected.length});
  const request = snapshot.pendingRequests[0];
  assert.ok(request);
  await reconnected.rpc("session.respond", { sessionId, requestId: request.id, response: { choice: "yes" } });
  await reconnected.event((event) => event.type === "session.status" && event.turnId === turnId && event.outcome === "completed");
  const finished = await reconnected.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(finished.timeline.filter((event) => event.type === "turn.outputTruncated").length, 0);
  const reply = finished.timeline.find((event) => event.type === "message.assistant");
  assert.ok(reply?.type === "message.assistant");
  assert.ok(reply.deferred);
  assert.equal((await read(reply)).text, expected+"long output");
  await assert.rejects(streamPage(0), /no longer streaming/);
});

hostTest("idle release rechecks active work and a prompt during shutdown resumes with the native ID", { timeout: 10_000 }, async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-idle-"));
  const firstCheck = Promise.withResolvers<void>();
  const checkResult = Promise.withResolvers<boolean>();
  const releaseStarted = Promise.withResolvers<void>();
  const finishRelease = Promise.withResolvers<void>();
  const opens: (string | undefined)[] = [];
  let checks = 0;
  let closes = 0;
  const provider: Provider = {
    id: "fixture", name: "Fixture",
    async probe() { return { available: true }; },
    async open(config) {
      opens.push(config.nativeSessionId);
      let closed = false;
      return {
        get closed() { return closed; },
        canReleaseIdle() {
          if (++checks !== 1) return true;
          firstCheck.resolve();
          return checkResult.promise;
        },
        async run(text, turn) {
          turn.saveSessionId(config.nativeSessionId ?? "saved-idle-thread");
          if (text === "approval") {
            await turn.request({ kind: "approval", title: "Approve?", choices: [{ id: "ok", label: "OK", effect: "allow", scope: "once" }] });
          }
          turn.update({ type: "message.delta", itemId: "reply", delta: text });
          return { outcome: "completed" };
        },
        async interrupt() {},
        async close() {
          closes++;
          releaseStarted.resolve();
          await finishRelease.promise;
          closed = true;
        },
      };
    },
  };
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider], { idleTimeoutMs: 25 });
  t.after(async () => {
    checkResult.resolve(false);
    finishRelease.resolve();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fixture", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (clientMessageId: string, text: string) =>
    client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && event.outcome === "completed");

  await settled((await send("first", "first")).turnId);
  await firstCheck.promise;
  const waiting = await send("second", "approval");
  const requested = await client.event((event) => event.type === "request.opened" && event.request.turnId === waiting.turnId);
  assert.ok(requested.type === "request.opened");
  checkResult.resolve(true);
  await delay(100);
  assert.equal(checks, 1);
  assert.equal(closes, 0);
  await client.rpc("session.respond", { sessionId, requestId: requested.request.id, response: { choice: "ok" } });
  await settled(waiting.turnId);
  await releaseStarted.promise;

  const next = await send("third", "after release");
  assert.deepEqual(opens, [undefined]);
  assert.equal(closes, 1);
  finishRelease.resolve();
  await settled(next.turnId);
  assert.deepEqual(opens, [undefined, "saved-idle-thread"]);
});

hostTest("concurrent creates recover one session, including after metadata eviction", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-create-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [fakeProvider([])], { idleTimeoutMs: 10 });
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const peer = await connect(daemon.discovery);
  const params = { sessionId: "draft-id", loginId: "fake", cwd: dataDir };
  const first = await Promise.all([client.rpc("session.create", params), peer.rpc("session.create", params)]);
  assert.deepEqual(first[0], first[1]);
  await peer.rpc("session.subscribe", { sessionId: params.sessionId });
  await delay(35);
  assert.deepEqual(await client.rpc("session.create", params), first[0]);
  assert.deepEqual(await client.rpc("sessions.list"), [{ ...first[0]!, workState: "idle", unread: false }]);
  await assert.rejects(peer.rpc("session.create", { ...params, cwd: tmpdir() }), /another login or directory/);
});

hostTest("an idle runtime without a native conversation is released after a rejected command", { timeout: 5000 }, async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-unused-"));
  const retired = Promise.withResolvers<void>();
  const provider = fakeProvider([]);
  provider.open = async () => ({
    closed: false, canReleaseIdle: () => true,
    async run() { throw new Error("Unexpected turn"); },
    async interrupt() {}, async close() { retired.resolve(); },
  });
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider], { idleTimeoutMs: 10 });
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: dataDir });
  await client.rpc("session.command", { sessionId, clientMessageId: "first", commandId: "missing", text: "/missing" });
  await retired.promise;
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "idle");
  assert.ok(snapshot.timeline.some(event => event.type === "session.status" && event.outcome === "failed"));
});

test("a failed transport startup releases the agent service and daemon lock", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "unimux-startup-"));
  const running = await startDaemon({ dataDir: join(root, "running"), port: 0 }, []);
  t.after(async () => {
    await running.close();
    await rm(root, { recursive: true, force: true });
  });

  const dataDir = join(root, "retry");
  const occupiedPort = Number(new URL(running.discovery.url).port);
  let shutdowns = 0;
  const provider = { ...fakeProvider([]), async shutdown() { shutdowns++; } };
  await assert.rejects(startDaemon({ dataDir, port: occupiedPort }, [provider]), { code: "EADDRINUSE" });
  assert.equal(shutdowns, 1);

  const restarted = await startDaemon({ dataDir, port: 0 }, [provider]);
  await Promise.all([restarted.close(), restarted.close()]);
  assert.equal(shutdowns, 2);
});

test("session titles follow admitted user messages and survive stale inference, retries and reopening", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unimux-titles-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "sessions.db");
  const provider = fakeProvider([]);
  const jobs: { input: string; model: string; signal: AbortSignal; finish: (title: string) => void }[] = [];
  provider.titles = { defaultModel: "fast", generate: ({ input, model, signal }) => new Promise(resolve => jobs.push({ input, model, signal, finish: resolve })) };
  provider.details = async () => ({ models: ["fast", "custom"].map(id => ({ id, name: id, options: [] })) });
  provider.open = async () => ({
    closed: false, async close() {}, async interrupt() {}, async run(_text, turn) {
      turn.update({ type: "message.completed", itemId: "reply-" + turn.turnId, text: "Assistant context" });
      return { outcome: "completed" };
    },
  });
  const store = new SessionStore(path);
  const manager = new SessionManager(new ProviderRegistry([provider]), store);
  try {
    const { id } = await manager.create({ loginId: "fake", cwd: directory });
    await manager.send(id, "one", "Repair the scrollbar");
    await delay(0);
    assert.equal(store.get(id)?.summary.title, "Repair the scrollbar");
    await manager.send(id, "one", "Repair the scrollbar");
    assert.equal(jobs[0]!.model, "fast");
    await assert.rejects(manager.titles.settings("fake", "other-provider-only"), /Unknown title model/);
    await manager.titles.settings("fake", "custom");
    await manager.send(id, "two", "Switch to diagram rendering");
    await delay(0);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0]!.signal.aborted, true);
    assert.match(jobs[1]!.input, /Repair the scrollbar/);
    assert.match(jobs[1]!.input, /Assistant context/);
    assert.equal(jobs[1]!.model, "custom");
    jobs[1]!.finish("Diagram rendering");
    jobs[0]!.finish("Old topic");
    await delay(0);
    assert.equal(store.get(id)?.summary.title, "Diagram rendering");
    await manager.send(id, "three", "Go ahead");
    await delay(0);
    jobs[2]!.finish("");
    await delay(0);
    assert.equal(store.get(id)?.summary.title, "Diagram rendering");
    await manager.shutdown();
    const reopened = new SessionStore(path);
    try {
      assert.equal(reopened.titleModel("fake"), "custom");
      assert.equal(reopened.get(id)?.summary.title, "Diagram rendering");
    } finally { reopened.close(); }
  } finally { await manager.shutdown(); store.close(); }
});
