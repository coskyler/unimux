import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { attachmentKey, type Attachment, type SessionSnapshot, type SessionSummary } from "@unimux/daemon-protocol";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { hostTest } from "./fixtures/host-test.js";
import { codexProvider } from "../src/services/agent/providers/codex/adapter.js";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import { AttachmentStore } from "../src/services/agent/sessions/attachments.js";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import type { Provider } from "../src/services/agent/providers/types.js";
import { mcpInteraction } from "../src/services/agent/providers/elicitation.js";
import { codexElicitation } from "../src/services/agent/providers/codex/elicitation.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex.js", import.meta.url));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=", "base64");

hostTest("Codex steering retains both user messages and drains durable queued attachments exactly once", async (t, { startDaemon, connect, stage }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-parity-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const path = join(dataDir, "image.png");
  await writeFile(path, png);
  const attachment = await stage(client, path);
  assert.equal(attachment.mimeType, "image/png");
  await writeFile(path, "The selected image has changed.");
  const send = (clientMessageId: string, text: string, extra = {}) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text, ...extra });
  const first = await send("first", "hold for steer");
  await client.event(e => e.type === "message.delta" && e.turnId === first.turnId);
  const queued = await send("queued", "inspect image", { delivery: "queue", attachments: [attachment] });
  assert.deepEqual(await send("queued", "inspect image", { delivery: "queue", attachments: [attachment] }), queued);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.queued?.[0]?.turnId, queued.turnId);
  assert.equal(snapshot.session.turnId, first.turnId);
  const guidance = await send("steer", "please continue", { delivery: "steer", expectedTurnId: first.turnId });
  assert.equal(guidance.turnId, first.turnId);
  assert.deepEqual(await send("steer", "please continue", { delivery: "steer", expectedTurnId: first.turnId }), guidance);
  await client.event(e => e.type === "session.status" && e.turnId === queued.turnId && e.outcome === "completed");
  const final = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(final.queued?.length, 0);
  assert.deepEqual(final.timeline.filter(e => e.type === "message.user").map(e => e.text), ["hold for steer", "please continue", "inspect image"]);
  assert.ok(final.timeline.some(e => e.type === "message.assistant" && e.text === "Steered: please continue"));
  assert.ok(final.timeline.some(e => e.type === "message.user" && e.clientMessageId === "steer" && e.steering?.status === "applied"));
  assert.ok(final.timeline.some(e => e.type === "message.assistant" && e.text === "image received"));
});

hostTest("Queued messages survive shutdown and do not start until explicitly resumed", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-queue-restart-"));
  const start = () => startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  let daemon = await start();
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  let client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const first = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "hold for steer", clientMessageId: "first" });
  await client.event(e => e.type === "message.delta" && e.turnId === first.turnId);
  const queue = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "follow-up", clientMessageId: "queued", delivery: "queue" });
  await client.rpc("session.send", { sessionId, text: "remove me", clientMessageId: "remove", delivery: "queue" });
  await client.rpc("session.queue.remove", { sessionId, clientMessageId: "remove" });
  await daemon.close();
  daemon = await start();
  client = await connect(daemon.discovery);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "idle");
  assert.deepEqual(snapshot.queued?.map(item => item.clientMessageId), ["queued"]);
  await client.rpc("session.queue.start", { sessionId });
  await client.event(e => e.type === "session.status" && e.turnId === queue.turnId && e.outcome === "completed");
  assert.equal((await client.rpc<SessionSnapshot>("session.subscribe", { sessionId })).queued?.length, 0);
});

hostTest("Codex MCP forms and confirmed child approval requests remain pending across disconnects", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-mcp-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])], { idleTimeoutMs: 20 });
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  let client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const formTurn = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "mcp form", clientMessageId: "form" });
  const form = await client.event(e => e.type === "request.opened" && e.request.kind === "form");
  assert.ok(form.type === "request.opened");
  await assert.rejects(client.rpc("session.respond", { sessionId, requestId: form.request.id, response: { form: { name: "Red", confirmed: true } } }), /valid form/);
  client.close();
  client = await connect(daemon.discovery);
  assert.equal((await client.rpc<SessionSnapshot>("session.subscribe", { sessionId })).pendingRequests[0]?.id, form.request.id);
  await assert.rejects(client.rpc("session.respond", { sessionId, requestId: form.request.id, response: { form: { name: "Blue", confirmed: false }, scope: "always" } }), /valid form/);
  await client.rpc("session.respond", { sessionId, requestId: form.request.id, response: { form: { name: "Blue", confirmed: false }, scope: "session" } });
  await client.event(e => e.type === "session.status" && e.turnId === formTurn.turnId && e.outcome === "completed");
  assert.ok(client.events.some(e => e.type === "message.assistant" && JSON.parse(e.text).content.confirmed === false && JSON.parse(e.text)._meta.persist === "session"));
  await client.rpc("session.send", { sessionId, text: "child approval", clientMessageId: "child" });
  const child = await client.event(e => e.type === "request.opened" && e.request.kind === "approval");
  assert.ok(child.type === "request.opened");
  assert.equal(child.request.turnId, null);
  client.close();
  await new Promise(resolve => setTimeout(resolve, 60));
  client = await connect(daemon.discovery);
  const waiting = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(waiting.session.status, "waiting");
  assert.equal(waiting.pendingRequests[0]?.id, child.request.id);
  await client.rpc("session.respond", { sessionId, requestId: child.request.id, response: { choice: "decline" } });
  assert.equal((await client.rpc<SessionSnapshot>("session.subscribe", { sessionId })).pendingRequests.length, 0);
});

for (const cancelled of [false, true]) hostTest(`Claude uses native multimodal blocks and ${cancelled ? "reports cancelled steering" : "priority-next steering without settling the wrong prompt"}`, async (t, { startDaemon, connect, stage }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-steer-"));
  const observed: SDKUserMessage[] = [];
  const started = (prompt: SDKUserMessage) => ({ type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" }) as unknown as SDKMessage;
  const result = (prompt: SDKUserMessage, text: string) => ({ type: "result", subtype: "success", is_error: false, session_id: "native", uuid: text, result: text, user_message_uuid: prompt.uuid }) as unknown as SDKMessage;
  const daemon = await startDaemon({ dataDir, port: 0 }, [claudeProvider({ executable: process.execPath, loadQuery: async () => ({ prompt }) => ({
    async *[Symbol.asyncIterator]() {
      const input = prompt[Symbol.asyncIterator]();
      const first = (await input.next()).value as SDKUserMessage;
      observed.push(first);
      yield started(first);
      yield { type: "system", subtype: "init", session_id: "native" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "first" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "working" } } } as SDKMessage;
      const steer = (await input.next()).value as SDKUserMessage;
      observed.push(steer);
      yield result(first, "first completed");
      if (cancelled) {
        yield { type: "command_lifecycle", command_uuid: steer.uuid, state: "cancelled" } as unknown as SDKMessage;
      } else {
        yield started(steer);
        yield result(steer, "steering applied");
      }
    },
    async interrupt() {},
    close() {},
  }) })]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const path = join(dataDir, "image.png");
  await writeFile(path, png);
  const attachment = await stage(client, path);
  const first = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "inspect", clientMessageId: "first", attachments: [attachment] });
  await client.event(e => e.type === "message.delta" && e.turnId === first.turnId);
  await client.rpc("session.send", { sessionId, text: "more guidance", clientMessageId: "steer", delivery: "steer", expectedTurnId: first.turnId });
  await client.event(e => e.type === "session.status" && e.turnId === first.turnId && e.outcome === "completed");
  assert.deepEqual(observed[0]?.message.content, [{ type: "text", text: "inspect" }, { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } }]);
  assert.equal(observed[1]?.priority, "next");
  assert.equal(client.events.some(e => e.type === "message.assistant" && e.text === "steering applied"), !cancelled);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  const guidance = snapshot.timeline.find(e => e.type === "message.user" && e.clientMessageId === "steer");
  assert.equal(guidance?.type === "message.user" && guidance.steering?.status, cancelled ? "rejected" : "applied");
});

hostTest("steers bind to the submitted foreground generation and multiple accepted messages settle independently", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-steer-target-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (clientMessageId: string, text: string, extra = {}) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text, ...extra });
  const previous = await send("previous", "first turn");
  await client.event(e => e.type === "session.status" && e.turnId === previous.turnId && e.outcome === "completed");
  const current = await send("current", "hold for multiple steers");
  await client.event(e => e.type === "message.delta" && e.turnId === current.turnId);
  await assert.rejects(send("stale", "old instruction", { delivery: "steer", expectedTurnId: previous.turnId }), /intended turn/);
  await assert.rejects(send("missing-target", "no target", { delivery: "steer" }), /Steering requires/);
  const target = { delivery: "steer", expectedTurnId: current.turnId };
  await send("rejected", "reject native", target);
  await client.event(e => e.type === "message.delivery" && e.clientMessageId === "rejected" && e.steering.status === "rejected");
  await send("uncertain", "uncertain native", target);
  await client.event(e => e.type === "message.delivery" && e.clientMessageId === "uncertain" && e.steering.status === "uncertain");
  await send("one", "accepted first", target);
  await client.event(e => e.type === "message.delivery" && e.clientMessageId === "one" && e.steering.status === "accepted");
  const before = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.ok(before.timeline.some(e => e.type === "message.user" && e.clientMessageId === "one" && e.steering?.status === "accepted"));
  await send("two", "accepted second", target);
  await client.event(e => e.type === "session.status" && e.turnId === current.turnId && e.outcome === "completed");
  const after = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(after.timeline.flatMap(e => e.type === "message.user" && e.steering ? [[e.clientMessageId, e.steering.status]] : []), [["rejected", "rejected"], ["uncertain", "uncertain"], ["one", "applied"], ["two", "applied"]]);
  assert.ok(after.timeline.some(e => e.type === "message.assistant" && e.text === "Steered: accepted first, accepted second"));
});

test("attachment preflight does not retain a stale managed session across idle eviction", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-admission-"));
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class DeferredAttachments extends AttachmentStore {
    override async resolve(attachments: readonly Attachment[]) {
      entered.resolve();
      await release.promise;
      return super.resolve(attachments);
    }
  }
  const attachments = new DeferredAttachments(join(dataDir, "attachments"));
  const active = Promise.withResolvers<void>();
  let opens = 0;
  const provider: Provider = {
    id: "fixture", name: "Fixture", capabilities: { attachments:{nativeMimeTypes:["image/png"]} },
    async probe() { return { available: true }; },
    async open() {
      ++opens;
      return {
        closed: false,
        async run(_text, context) {
          active.resolve();
          await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }));
          return { outcome: "interrupted" };
        },
        async interrupt() {}, async close() {},
      };
    },
  };
  const manager = new SessionManager(new ProviderRegistry([provider]), store, { idleTimeoutMs: 5 }, attachments);
  t.after(async () => { release.resolve(); await manager.shutdown(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { id } = await manager.create({ loginId: provider.id, cwd: dataDir });
  const path = join(dataDir, "image.png");
  await writeFile(path, png);
  const file = await attachments.draft(await attachments.stage(path));
  const preflight = manager.send(id, "image", "first attachment", undefined, [file]);
  const rejected = assert.rejects(preflight, /must be idle/);
  await entered.promise;
  // Let the idle sweep evict metadata-only sessions while filesystem work is held.
  await delay(30);
  const other = await manager.send(id, "other", "new foreground");
  await active.promise;
  release.resolve();
  await rejected;
  assert.equal(manager.snapshot(id).session.turnId, other.turnId);
  assert.equal(opens, 1);
});

hostTest("Codex buffers native interaction requests that arrive before thread attachment completes", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-early-mcp-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture, "--early-request"])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  await client.rpc("session.send", { sessionId, text: "hold for steer", clientMessageId: "first" });
  const request = await client.event(e => e.type === "request.opened" && e.request.kind === "form");
  assert.ok(request.type === "request.opened" && request.request.turnId === null);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "running");
  assert.equal(snapshot.pendingRequests[0]?.id, request.request.id);
  await client.rpc("session.respond", { sessionId, requestId: request.request.id, response: { form: {} } });
  await client.event(e => e.type === "request.closed" && e.requestId === request.request.id);
});

hostTest("Claude subagent approval survives the foreground result and does not gate unrelated steering", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-subagent-"));
  const allowFinish = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  const daemon = await startDaemon({ dataDir, port: 0 }, [claudeProvider({ executable: process.execPath, loadQuery: async () => ({ prompt, options }) => ({
    async *[Symbol.asyncIterator]() {
      const input = prompt[Symbol.asyncIterator]();
      const first = (await input.next()).value as SDKUserMessage;
      yield { type: "command_lifecycle", command_uuid: first.uuid, state: "started" } as unknown as SDKMessage;
      void options.canUseTool?.("Bash", { command: "echo child" }, {
        agentID: "background-worker", requestId: "child-permission", toolUseID: "child-tool", signal: new AbortController().signal,
      }).then(response.resolve);
      await allowFinish.promise;
      yield { type: "result", subtype: "success", is_error: false, session_id: "native", uuid: "result", result: "root done", user_message_uuid: first.uuid } as unknown as SDKMessage;
      await response.promise;
    },
    async interrupt() { allowFinish.resolve(); }, close() { allowFinish.resolve(); },
  }) })]);
  t.after(async () => { allowFinish.resolve(); await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  let client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const first = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "root prompt", clientMessageId: "root" });
  const request = await client.event(e => e.type === "request.opened");
  assert.equal(request.request.turnId, null);
  assert.equal((await client.rpc<SessionSnapshot>("session.subscribe", { sessionId })).session.status, "running");
  allowFinish.resolve();
  await client.event(e => e.type === "session.status" && e.turnId === first.turnId && e.outcome === "completed");
  client.close();
  client = await connect(daemon.discovery);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "waiting");
  assert.equal(snapshot.pendingRequests[0]?.id, request.request.id);
  await client.rpc("session.respond", { sessionId, requestId: request.request.id, response: { choice: "deny" } });
  assert.equal((await response.promise as { behavior: string }).behavior, "deny");
});

test("MCP translation preserves supported constraints and rejects unsupported ones rather than silently weakening them", () => {
  const form = (field: unknown) => mcpInteraction({ serverName: "fixture", mode: "form", message: "Choose", requestedSchema: { type: "object", properties: { value: field }, required: ["value"] } });
  assert.equal(form({ type: "string", pattern: "^fixed$" }), undefined);
  assert.equal(form({ type: "number", enum: [1, 2] }), undefined);
  assert.equal(form({ type: "array", items: { type: "string", minLength: 3 } }), undefined);
  const valid = form({ type: "string", const: "fixed", default: "invalid" });
  assert.ok(valid?.kind === "form");
  assert.deepEqual(valid.fields[0]?.options, ["fixed"]);
  assert.equal(valid.fields[0]?.default, undefined);
});

test("daemon recovery marks admitted but unconfirmed steering uncertain without replay", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-steer-recovery-"));
  const db = join(dataDir, "sessions.sqlite");
  const original = new SessionStore(db);
  const at = new Date().toISOString();
  const session: SessionSummary = { id: "recover", loginId: "fixture", cwd: dataDir, status: "running", turnId: "turn", createdAt: at, updatedAt: at };
  original.create(session);
  original.record(session, [
    { type: "message.user", sessionId: session.id, turnId: "turn", clientMessageId: "pending", text: "pending", at, sequence: 1, steering: { status: "pending" } },
    { type: "message.user", sessionId: session.id, turnId: "turn", clientMessageId: "accepted", text: "accepted", at, sequence: 2, steering: { status: "accepted" } },
    { type: "message.user", sessionId: session.id, turnId: "turn", clientMessageId: "applied", text: "applied", at, sequence: 3, steering: { status: "applied" } },
  ], 3);
  original.close();
  const recovered = new SessionStore(db);
  const manager = new SessionManager(new ProviderRegistry([]), recovered);
  t.after(async () => { await manager.shutdown(); recovered.close(); await rm(dataDir, { recursive: true, force: true }); });
  const snapshot = manager.snapshot(session.id);
  assert.equal(snapshot.session.status, "idle");
  assert.deepEqual(snapshot.timeline.flatMap(e => e.type === "message.user" ? [[e.clientMessageId, e.steering?.status]] : []), [["pending", "uncertain"], ["accepted", "uncertain"], ["applied", "applied"]]);
});

test("steering handoff is FIFO and undispatched input cannot leak across a finished turn", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-steer-fifo-"));
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  const started = Promise.withResolvers<void>();
  const firstEntered = Promise.withResolvers<void>();
  const secondEntered = Promise.withResolvers<void>();
  const firstAck = Promise.withResolvers<void>();
  const secondAck = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const dispatched: string[] = [];
  const provider: Provider = {
    id: "fixture", name: "Fixture", capabilities: { steer: true },
    async probe() { return { available: true }; },
    async open() { return {
      closed: false,
      async run(text) {
        if (text === "first") { started.resolve(); await finish.promise; }
        return { outcome: "completed" };
      },
      async steer(text, input) {
        dispatched.push(text);
        if (text === "one") { firstEntered.resolve(); await firstAck.promise; input.report({ status: "applied" }); }
        if (text === "two") { secondEntered.resolve(); await secondAck.promise; input.report({ status: "accepted" }); }
      },
      async interrupt() { finish.resolve(); }, async close() { finish.resolve(); },
    }; },
  };
  const manager = new SessionManager(new ProviderRegistry([provider]), store);
  t.after(async () => { finish.resolve(); firstAck.resolve(); secondAck.resolve(); await manager.shutdown(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { id } = await manager.create({ loginId: provider.id, cwd: dataDir });
  const first = await manager.send(id, "root", "first");
  await started.promise;
  const steer = (message: string) => manager.send(id, message, message, undefined, undefined, "steer", first.turnId);
  await steer("one");
  await firstEntered.promise;
  await steer("two");
  await delay(10);
  assert.deepEqual(dispatched, ["one"]);
  firstAck.resolve();
  await secondEntered.promise;
  await steer("three");
  const settled = Promise.withResolvers<void>();
  const unlisten = manager.listen(e => { if (e.type === "session.status" && e.turnId === first.turnId && e.outcome) settled.resolve(); });
  finish.resolve();
  await settled.promise;
  unlisten();
  await manager.send(id, "new", "new turn");
  secondAck.resolve();
  await delay(10);
  assert.deepEqual(dispatched, ["one", "two"]);
  const statuses = manager.snapshot(id).timeline.flatMap(e => e.type === "message.user" && e.steering ? [[e.clientMessageId, e.steering.status]] : []);
  assert.deepEqual(statuses, [["one", "applied"], ["two", "uncertain"], ["three", "rejected"]]);
});

test("Codex MCP consent fields and persistence metadata express one explicit authorization decision", () => {
  const request = codexElicitation({ serverName: "fixture", message: "Allow access?", mode: "form",
    _meta: { persist: ["session", "always"] }, requestedSchema: { type: "object", required: ["approval"], properties: {
      approval: { type: "string", oneOf: [{ const: "once", title: "Once" }, { const: "session", title: "This session" }, { const: "always", title: "Always" }], default: "always" },
    } } });
  assert.ok(request?.interaction.kind === "form");
  assert.equal(request.interaction.approvalScopes, undefined);
  assert.equal(request.interaction.fields[0]?.default, undefined);
  assert.deepEqual(request.respond({ form: { approval: "once" } }), { action: "accept", content: { approval: "once" }, _meta: null });
  assert.deepEqual(request.respond({ form: { approval: "session" } }), { action: "accept", content: { approval: "session" }, _meta: { persist: "session" } });
  const nullable = codexElicitation({ serverName: "fixture", message: "Allow?", mode: "form", requestedSchema: { type: "object", properties: {
    approval: { type: "string", title: null, default: null, enum: ["once", "always"], enumNames: null },
  } } });
  assert.deepEqual(nullable?.respond({ form: { approval: "always" } }), { action: "accept", content: { approval: "always" }, _meta: { persist: "always" } });
  const general = codexElicitation({ serverName: "fixture", message: "Choose a schedule", mode: "form", requestedSchema: { type: "object", properties: {
    schedule: { type: "string", enum: ["once", "always"] },
    always: { type: "boolean", title: "Always repeat" },
  } } });
  assert.deepEqual(general?.respond({ form: { schedule: "always", always: true } }), { action: "accept", content: { schedule: "always", always: true }, _meta: null });
  const boolean = codexElicitation({ serverName: "fixture", message: "Allow access?", mode: "form", requestedSchema: { type: "object", properties: {
    always: { type: "boolean", title: "Always allow access", default: true },
  } } });
  assert.ok(boolean?.interaction.kind === "form");
  assert.equal(boolean.interaction.fields[0]?.default, undefined);
  assert.deepEqual(boolean.respond({ form: { always: true } }), { action: "accept", content: { always: true }, _meta: { persist: "always" } });
});


for (const asynchronous of [false, true]) hostTest(`Codex ${asynchronous ? "asynchronous" : "synchronous"} forms preserve all 40 questions and answers`, async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-many-questions-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "ask", text: asynchronous ? "async questions 40" : "questions 40" });
  const opened = await client.event(e => e.type === "request.opened");
  assert.ok(opened.type === "request.opened" && opened.request.kind === "question");
  assert.equal(opened.request.questions.length, 40);
  assert.equal(opened.request.questions[39]?.prompt, "Question 40?");
  if (asynchronous) await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  const answers = Object.fromEntries(opened.request.questions.map(q => [q.id, [asynchronous ? "0" : "Yes"]]));
  await client.rpc("session.respond", { sessionId, requestId: opened.request.id, response: { answers } });
  await client.event(e => e.type === "request.closed" && e.requestId === opened.request.id);
  await client.event(e => e.type === "session.status" && e.outcome === "completed" && (asynchronous ? e.turnId !== turnId : e.turnId === turnId));
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.pendingRequests.length, 0);
  const history = snapshot.timeline.find(e => e.type === "request.opened" && e.request.id === opened.request.id);
  assert.ok(history?.type === "request.opened");
  assert.deepEqual(history.resolution?.response, { answers });
  if (asynchronous) {
    assert.ok(snapshot.timeline.some(e => e.type === "message.user" && e.text.includes("Question 40?\nYes")));
  } else {
    const expected = Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, { answers: values }]));
    assert.ok(snapshot.timeline.some(e => e.type === "message.assistant" && e.text === JSON.stringify(expected)));
  }
});

hostTest("native asynchronous questions reclassify provisional text, survive restart, and admit one explicit answer", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(),"unimux-async-question-"));
  const start = ()=>startDaemon({dataDir,port:0},[codexProvider(process.execPath,[fixture])]);
  let daemon = await start();
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  let client = await connect(daemon.discovery);
  const {id:sessionId} = await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  await client.rpc("session.send",{sessionId,clientMessageId:"ask",text:"async question fixture"});
  const opened = await client.event(e=>e.type === "request.opened");
  assert.equal(opened.type,"request.opened");
  assert.equal(opened.request.responseMode,"message");
  await client.event(e=>e.type === "session.status" && e.outcome === "completed");
  assert.ok(client.events.some(e=>e.type === "message.delta" && e.itemId === "comment" && e.phase === "commentary"));
  const before = await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.equal(before.session.status,"idle");
  assert.equal(before.workState,"waiting");
  assert.equal(before.latestFinishedTurn,undefined);
  assert.equal(before.pendingRequests.length,1);
  assert.ok(!before.timeline.some(e=>e.type === "message.assistant" && e.text === "Which color?"));
  await daemon.close();
  daemon = await start();
  client = await connect(daemon.discovery);
  const restored = await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.deepEqual(restored.pendingRequests,before.pendingRequests);
  assert.equal(restored.workState,"waiting");
  await client.rpc("session.respond",{sessionId,requestId:opened.request.id,response:{answers:{"0":["0"]}}});
  await client.event(e=>e.type === "session.status" && e.outcome === "completed");
  const after = await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.equal(after.pendingRequests.length,0);
  assert.equal(after.timeline.filter(e=>e.type === "message.user" && e.text.includes("Which color?\nBlue")).length,1);
  assert.ok(after.timeline.some(e=>e.type === "request.opened" && e.resolution?.status === "answered"));
});

hostTest("async Codex answers steer the still-active turn rather than starting a second turn", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-async-steer-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "ask", text: "async question hold" });
  const opened = await client.event(e => e.type === "request.opened");
  assert.equal(opened.type, "request.opened");
  await client.rpc("session.respond", { sessionId, requestId: opened.request.id, response: { answers: { "0": ["0"] } } });
  await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  const after = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  const answers = after.timeline.filter(e => e.type === "message.user" && e.text.includes("Which color?\nBlue"));
  assert.equal(answers.length, 1);
  assert.ok(answers[0]?.type === "message.user" && answers[0].turnId === turnId && answers[0].steering?.status === "applied");
  assert.equal(after.queued?.length, 0);
  assert.equal(after.pendingRequests.length, 0);
  assert.ok(after.timeline.some(e => e.type === "request.opened" && e.resolution?.status === "answered"));
});

test("async answers queue when the active provider cannot steer, then drain normally", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-async-queue-"));
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  const opened = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const provider: Provider = {
    id: "fixture", name: "Fixture",
    async probe() { return { available: true }; },
    async open() { return {
      closed: false,
      async run(text, context) {
        prompts.push(text);
        if (text === "ask") {
          context.update({ type: "question.asked", itemId: "question", questions: [{ id: "color", prompt: "Which color?" }] });
          opened.resolve();
          await finish.promise;
        }
        return { outcome: "completed" };
      },
      async interrupt() { finish.resolve(); }, async close() { finish.resolve(); },
    }; },
  };
  const manager = new SessionManager(new ProviderRegistry([provider]), store);
  t.after(async () => { finish.resolve(); await manager.shutdown(); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { id } = await manager.create({ loginId: provider.id, cwd: dataDir });
  await manager.send(id, "ask", "ask");
  await opened.promise;
  const request = manager.snapshot(id).pendingRequests[0]!;
  await manager.respond(id, request.id, { answers: { color: ["Blue"] } });
  const pending = manager.snapshot(id);
  assert.equal(pending.queued?.length, 1);
  assert.equal(pending.pendingRequests.length, 0);
  assert.deepEqual(prompts, ["ask"]);
  const completed = Promise.withResolvers<void>();
  const queuedTurn = pending.queued![0]!.turnId;
  const unlisten = manager.listen(e => { if (e.type === "session.status" && e.turnId === queuedTurn && e.outcome === "completed") completed.resolve(); });
  finish.resolve();
  await completed.promise;
  unlisten();
  assert.deepEqual(prompts, ["ask", "Answers to your questions:\n\nWhich color?\nBlue"]);
  assert.equal(manager.snapshot(id).queued?.length, 0);
});

test("Codex tool results keep files, text and failures on the original activity", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-image-activity-"));
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  const manager = new SessionManager(new ProviderRegistry([codexProvider(process.execPath, [fixture])]), store,
    {}, new AttachmentStore(join(dataDir, "attachments")));
  t.after(async () => { await manager.shutdown(); store.close(); await rm(dataDir, {recursive:true,force:true}); });
  const {id} = await manager.create({loginId:"codex",cwd:dataDir});
  const completed = Promise.withResolvers<void>();
  manager.listen(event => {
    if (event.type === "session.status" && event.outcome === "completed") completed.resolve();
  });
  await manager.send(id, "tools", "tool media fixture");
  await completed.promise;
  const tools = manager.snapshot(id).timeline.filter(e => e.type === "tool.updated");
  assert.deepEqual(tools.map(tool => tool.itemId), ["mcp", "dynamic"]);
  const [mcp, dynamic] = tools;
  assert.equal(mcp?.attachments?.length, 3);
  assert.equal(mcp?.attachments?.[2]?.size, 4);
  assert.equal(mcp?.attachments?.[2]?.mimeType, "application/octet-stream");
  assert.equal(mcp?.status, "completed");
  assert.match(mcp?.output ?? "", /file contents/);
  assert.match(mcp?.output ?? "", /example:preview/);
  assert.match(mcp?.output ?? "", /ordinary JSON/);
  assert.match(mcp?.output ?? "", /could not be saved/);
  assert.equal(dynamic?.attachments?.length, 1);
  assert.doesNotMatch(JSON.stringify(tools), /iVBOR|base64|AQIDBA==/);
  for (const image of [mcp!.attachments![0]!, mcp!.attachments![1]!, dynamic!.attachments![0]!]) {
    const file = await manager.openAttachment(await manager.authorizeAttachment(image, id));
    try { assert.deepEqual(await file.readFile(), png); }
    finally { await file.close(); }
  }
});

test("native image generation retains its activity category through media settlement", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-image-activity-"));
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  const manager = new SessionManager(new ProviderRegistry([codexProvider(process.execPath, [fixture])]), store,
    {}, new AttachmentStore(join(dataDir, "attachments")));
  t.after(async () => { await manager.shutdown(); store.close(); await rm(dataDir, {recursive:true,force:true}); });
  const {id} = await manager.create({loginId:"codex",cwd:dataDir});
  const completed = Promise.withResolvers<void>();
  const statuses: string[] = [];
  const unlisten = manager.listen(event => {
    if (event.type === "tool.updated" && event.itemId === "generated") statuses.push(`${event.category}:${event.status}`);
    if (event.type === "session.status" && event.outcome) completed.resolve();
  });
  t.after(unlisten);
  await manager.send(id, "output", "image output fixture");
  await completed.promise;
  assert.ok(statuses.includes("image:running"));
  assert.equal(statuses.at(-1), "image:completed");
  assert.ok(statuses.every(status=>status.startsWith("image:")));
  const item = manager.snapshot(id).timeline.find(item=>item.type === "tool.updated" && item.category === "image");
  assert.ok(item?.type === "tool.updated" && item.status === "completed" && item.attachments?.length);
});

hostTest("native image and file change output are durable and image reads require a conversation reference",async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(),"unimux-output-"));
  const start=()=>startDaemon({dataDir,port:0},[codexProvider(process.execPath,[fixture])]);
  let daemon=await start();
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  let client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  await client.rpc("session.send",{sessionId,clientMessageId:"output",text:"image output fixture"});
  await client.event(e=>e.type === "tool.updated" && e.category === "image" && e.status === "running");
  await client.event(e=>e.type === "session.status" && e.outcome === "completed");
  await daemon.close();
  daemon=await start();
  client=await connect(daemon.discovery);
  const snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const image=snapshot.timeline.find(e=>e.type === "tool.updated" && e.category === "image");
  assert.ok(image?.type === "tool.updated" && image.attachments?.length);
  const file=image.attachments[0]!;
  const {url}=await client.rpc<{url:string}>("attachment.url",{sessionId,file});
  assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()),png);
  const {id:other}=await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await assert.rejects(client.rpc("attachment.url",{sessionId:other,file}),/unavailable/);
  assert.ok(snapshot.timeline.some(e=>e.type === "tool.updated" && e.fileChanges?.[0]?.diff === "-old\n+new"));
});

hostTest("queue withdrawal is idempotent across restart and promotion admits exactly once to the foreground", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-queue-action-"));
  const start = () => startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  let daemon = await start();
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  let client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const first = await client.rpc<{turnId:string}>("session.send", {sessionId, clientMessageId:"first",text:"hold for steer"});
  await client.event(e => e.type === "message.delta" && e.turnId === first.turnId);
  for (const name of ["withdraw","promote"]) await client.rpc("session.send", {sessionId, clientMessageId:name,text:name,delivery:"queue"});
  const withdrawal = {sessionId,clientMessageId:"withdraw",withdrawalId:"draft-owner"};
  await client.rpc("session.queue.withdraw", withdrawal);
  await client.rpc("session.queue.withdraw", withdrawal);
  await assert.rejects(client.rpc("session.queue.withdraw", {...withdrawal,withdrawalId:"another-window"}), /no longer queued/);
  await assert.rejects(client.rpc("session.queue.steer",{sessionId,clientMessageId:"promote",expectedTurnId:"old-turn"}), /cannot be steered/);
  const promoted = await client.rpc<{turnId:string}>("session.queue.steer",{sessionId,clientMessageId:"promote",expectedTurnId:first.turnId});
  assert.equal(promoted.turnId, first.turnId);
  await client.event(e=>e.type==="session.status" && e.outcome==="completed" && e.turnId===first.turnId);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.deepEqual(snapshot.queued,[]);
  assert.deepEqual(snapshot.timeline.filter(e=>e.type==="message.user").map(e=>e.text),["hold for steer","promote"]);
  await assert.rejects(client.rpc("session.queue.steer",{sessionId,clientMessageId:"promote",expectedTurnId:first.turnId}), /not available/);
  await daemon.close();
  daemon = await start();
  client = await connect(daemon.discovery);
  await client.rpc("session.queue.withdraw",withdrawal);
  assert.deepEqual((await client.rpc<SessionSnapshot>("session.subscribe",{sessionId})).queued,[]);
});

hostTest("bounded attachment uploads cannot overwrite a concurrent upload, accept supported bytes, and abort cleanly", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-upload-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const bytes = Buffer.concat([png, Buffer.alloc(128*1024)]);
  const part = {uploadId:"one",name:"clipboard.png",mimeType:"image/png",size:bytes.length,offset:0,data:bytes.subarray(0,128*1024).toString("base64")};
  assert.equal(await client.rpc("attachment.upload",part),null);
  await assert.rejects(client.rpc("attachment.upload",{...part,uploadId:"two"}),/Another attachment/);
  await assert.rejects(client.rpc("attachment.upload",{...part,offset:1}),/out of sequence/);
  const attachment = await client.rpc<Attachment>("attachment.upload",{...part,offset:128*1024,data:bytes.subarray(128*1024).toString("base64")});
  assert.equal(attachment.size,bytes.length);
  assert.equal(attachment.name,"clipboard.png");
  await client.rpc("attachment.upload",part);
  await client.rpc("attachment.upload.abort",{uploadId:"one"});
  await assert.rejects(client.rpc("attachment.upload",{...part,offset:128*1024,data:bytes.subarray(128*1024).toString("base64")}),/out of sequence/);
  const fallback=await client.rpc<Attachment>("attachment.upload",{...part,uploadId:"invalid",size:4,data:Buffer.from("text").toString("base64")});
  assert.equal(fallback.mimeType,"application/octet-stream");
  await assert.rejects(client.rpc("attachment.url",{file:fallback}),/no.*inline media preview/);
});

test("withdrawing a queue head during preflight starts the next follow-up exactly once", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-drain-"));
  const attachments = new AttachmentStore(dir);
  const file = await attachments.draft(await attachments.media({data: png.toString("base64"), mimeType: "image/png"}, "queued.png"));
  const store = new SessionStore(":memory:");
  const finish = Promise.withResolvers<void>(), preflight = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const runs: string[] = [];
  const provider: Provider = {
    id: "fixture", name: "Fixture", capabilities: {attachments: {nativeMimeTypes: ["image/png"]}},
    probe: async () => ({available: true}), open: async () => ({
      closed: false, async interrupt() {}, async close() {},
      async run(text) { runs.push(text); if (text === "first") await finish.promise; return {outcome: "completed"}; },
    }),
  };
  const manager = new SessionManager(new ProviderRegistry([provider]), store, {}, attachments);
  t.after(async () => { resume.resolve(); finish.resolve(); await manager.shutdown(); store.close(); await rm(dir, {recursive: true, force: true}); });
  const {id} = await manager.create({loginId: "fixture", cwd: dir});
  await manager.send(id, "first", "first");
  await manager.send(id, "head", "head", undefined, [file], "queue");
  const {turnId} = await manager.send(id, "next", "next", undefined, undefined, "queue");
  const resolve = attachments.resolve.bind(attachments);
  t.mock.method(attachments, "resolve", async (files: Attachment[]) => { preflight.resolve(); await resume.promise; return resolve(files); });
  const completed = Promise.withResolvers<void>();
  manager.listen(event => { if (event.type === "session.status" && event.turnId === turnId && event.outcome) completed.resolve(); });
  finish.resolve();
  await preflight.promise;
  assert.equal(manager.snapshot(id).workState, "working");
  assert.equal(manager.snapshot(id).latestFinishedTurn, undefined);
  manager.withdrawQueued(id, "head", "withdrawal");
  resume.resolve();
  await completed.promise;
  assert.deepEqual(runs, ["first", "next"]);
});

test("cancelling an asynchronous question during attachment preflight cannot send a stale answer", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"unimux-async-attachment-race-"));
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  class DeferredAttachments extends AttachmentStore {
    override async resolve(files:readonly Attachment[]) {
      entered.resolve(); await release.promise; return super.resolve(files);
    }
  }
  const attachments=new DeferredAttachments(join(dataDir,"attachments"));
  const attachment=await attachments.draft(await attachments.media({data:png.toString("base64"),mimeType:"image/png"},"answer.png"));
  const provider:Provider={
    id:"fixture",name:"Fixture",capabilities:{steer:true,attachments:{nativeMimeTypes:["image/png"]}},
    probe:async()=>({available:true}),open:async()=>({
      closed:false,interrupt:async()=>{},close:async()=>{},
      run:async(_text,turn)=>{turn.update({type:"question.asked",itemId:"question",questions:[{id:"answer",prompt:"Which?"}]});return {outcome:"completed"};}
    })
  };
  const store = new SessionStore(join(dataDir,"sessions.sqlite"));
  const manager = new SessionManager(new ProviderRegistry([provider]),store,{},attachments);
  t.after(async()=>{release.resolve();await manager.shutdown();store.close();await rm(dataDir,{recursive:true,force:true});});
  const {id}=await manager.create({loginId:"fixture",cwd:dataDir});
  const finished=Promise.withResolvers<void>();
  const stop=manager.listen(event=>{ if(event.type==="session.status" && event.outcome==="completed") finished.resolve(); });
  await manager.send(id,"ask","ask");
  await finished.promise; stop();
  const request=manager.snapshot(id).pendingRequests[0]!;
  const answer=manager.respond(id,request.id,{answers:{answer:["yes"]},attachments:[attachment]});
  await entered.promise;
  await manager.respond(id,request.id,{cancel:true});
  release.resolve();
  await assert.rejects(answer,/no longer pending/);
  assert.equal(manager.snapshot(id).timeline.filter(item=>item.type==="message.user").length,1);
});

hostTest("Codex steers with the active model's input formats and dispatches queued files with the next model", async (t, { startDaemon, connect, stage }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-model-inputs-"));
  const provider = codexProvider(process.execPath, [fixture, "--model-inputs"]);
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir, model: "written" });
  await client.rpc("session.subscribe", { sessionId });
  const files: Attachment[] = [];
  const wav = Buffer.from("RIFF    WAVEfmt fixture");
  for (const [name, bytes] of [["diagram.png", png], ["voice.wav", wav], ["voice.bin", wav]] as const) {
    const path = join(dataDir, name);
    await writeFile(path, bytes);
    files.push(await stage(client, path));
  }
  assert.deepEqual(files.map(file => file.mimeType), ["image/png", "audio/wav", "audio/wav"]);
  const send = (clientMessageId: string, text: string, extra = {}) =>
    client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text, ...extra });
  const first = await send("first", "hold for steer");
  await client.event(e => e.type === "message.delta" && e.turnId === first.turnId);
  const queued = await send("second", "inspect modalities", { delivery: "queue", attachments: files });
  await client.rpc("session.configure", { sessionId, settings: { model: "media", options: {} } });
  await send("follow", "inspect modalities", { delivery: "steer", expectedTurnId: first.turnId, attachments: files });
  await client.event(e => e.type === "session.status" && e.turnId === queued.turnId && e.outcome === "completed");
  const replies = client.events.flatMap(e => e.type === "message.assistant" && e.text.startsWith("ref=") ? [e.text] : []);
  assert.deepEqual(replies, ["ref=diagram.png,ref=voice.wav,ref=voice.bin", "ref=voice.bin,localImage=diagram.png,localAudio=voice.wav"]);
});

hostTest("mixed Codex attachments use native images and managed references through queued and steered turns without rewriting history",async (t, { startDaemon, connect, stage }) => {
  const dataDir=await mkdtemp(join(tmpdir(),"unimux-mixed-attachments-"));
  const daemon=await startDaemon({dataDir,port:0},[codexProvider(process.execPath,[fixture])]);
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  const client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  const files:Attachment[]=[];
  for(const [name,bytes] of [["diagram.png",png],["notes.txt",Buffer.from("fixture text")],["manual.pdf",Buffer.from("%PDF-1.7 fixture")],["clip.mp4",Buffer.from("0000ftypisomfixture")]] as const) {
    const path=join(dataDir,name);await writeFile(path,bytes);
    files.push(await stage(client, path));
    await writeFile(path,"changed after staging");
  }
  assert.deepEqual(files.map(file=>file.mimeType),["image/png","text/plain","application/pdf","video/mp4"]);
  const send=(clientMessageId:string,text:string,extra={})=>client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId,text,...extra});
  const first=await send("first","hold for steer");
  await client.event(e=>e.type==="message.delta"&&e.turnId===first.turnId);
  const queued=await send("queued","inspect mixed files",{delivery:"queue",attachments:files});
  await send("steer","inspect mixed files",{delivery:"steer",expectedTurnId:first.turnId,attachments:files});
  await client.event(e=>e.type==="session.status"&&e.turnId===queued.turnId&&e.outcome==="completed");
  for (const turnId of [first.turnId,queued.turnId]) {
    assert.ok(client.events.some(e=>e.type==="message.assistant"&&e.turnId===turnId&&e.text==="Mixed attachments received"));
  }
  const snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  for(const key of ["queued","steer"]) {
    const item=snapshot.timeline.find(i=>i.type==="message.user"&&i.clientMessageId===key);
    assert.ok(item?.type==="message.user");
    assert.equal(item.text,"inspect mixed files");
    assert.deepEqual(item.attachments,files.map(({draftKey:_,...file})=>file));
  }
});

hostTest("arbitrary and empty files can be staged without exposing active content through media URLs",async (t, { startDaemon, connect, stage }) => {
  const dataDir=await mkdtemp(join(tmpdir(),"unimux-file-references-"));
  const daemon=await startDaemon({dataDir,port:0},[codexProvider(process.execPath,[fixture])]);
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  const client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  const arbitrary=await client.rpc<Attachment>("attachment.upload",{uploadId:"unknown",name:"sample.unknownext",mimeType:"",offset:0,data:Buffer.from("untagged").toString("base64"),size:8});
  assert.equal(arbitrary.mimeType,"application/octet-stream");
  const empty=await client.rpc<Attachment>("attachment.upload",{uploadId:"empty",name:"empty.txt",mimeType:"text/plain",offset:0,data:"",size:0});
  assert.equal(empty.size,0);
  const html=await client.rpc<Attachment>("attachment.upload",{uploadId:"html",name:"page.html",mimeType:"text/html",offset:0,data:Buffer.from("<html>fixture</html>").toString("base64"),size:20});
  assert.equal(html.mimeType,"text/html");
  await assert.rejects(client.rpc("attachment.url",{file:html}),/inline media preview/);
  const renamed={...arbitrary,name:"sample.txt"};
  await assert.rejects(client.rpc("session.send",{sessionId,clientMessageId:"unauthorized",text:"read",attachments:[renamed]}),/unavailable/);
  const store=new AttachmentStore(join(dataDir,"attachments"));
  const [resolved]=await store.resolve([arbitrary]);
  assert.ok(resolved?.path.endsWith(".unknownext"));
  const zeroPath=join(dataDir,"empty.txt");await writeFile(zeroPath,"");
  assert.equal((await stage(client, zeroPath)).id,empty.id);
  const bad=join(dataDir,"fake.png");await writeFile(bad,"not an image");
  await assert.rejects(store.stageMedia(bad),/Unsupported media format/);
  const generic=await stage(client, bad);
  assert.equal(generic.mimeType,"application/octet-stream");
  // Different names/extensions may share the same digest; both references
  // remain independently authorized and restart-safe when present in history.
  const otherPath=join(dataDir,"copy.custom");await writeFile(otherPath,"untagged");
  const other=await stage(client, otherPath);
  assert.equal(other.id,arbitrary.id);
  await client.rpc("session.subscribe",{sessionId});
  const first=await client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId:"first",text:"files",attachments:[arbitrary,other]});
  await client.event(e=>e.type==="session.status"&&e.turnId===first.turnId&&e.outcome==="completed");
  const {draftKey:_,...saved}=other;
  const second=await client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId:"second",text:"copy",attachments:[saved]});
  await client.event(e=>e.type==="session.status"&&e.turnId===second.turnId&&e.outcome==="completed");
});

test("concurrent uploads with a real hash prefix collision retain readable, stable paths", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unimux-attachment-collision-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  // These two byte sequences have the same first eight SHA-256 hex characters.
  const contents = ["unimux-collision-2292", "unimux-collision-31890"];
  const digests = contents.map(text => createHash("sha256").update(text).digest("hex"));
  const prefix = digests[0]!.slice(0, 8);
  assert.equal(digests[1]!.slice(0, 8), prefix);
  const name = "Release notes α.txt";
  async function upload(store: AttachmentStore, text: string, filename = name, hint = "text/plain") {
    const bytes = Buffer.from(text);
    const upload = await store.begin(filename, hint, bytes.length);
    const file = await upload.append(bytes, 0);
    assert.ok(file);
    return file;
  }

  const first = new AttachmentStore(directory);
  const files = await Promise.all([...contents, ...contents].map(text => upload(first, text)));
  assert.deepEqual(files.slice(0, 2), files.slice(2));
  const short = files.slice(0, 2).findIndex(file => file.id === prefix);
  assert.notEqual(short, -1);
  const collision = 1 - short;
  assert.equal(files[collision]!.id, digests[collision]);

  const restored = new AttachmentStore(directory);
  for (const [index, file] of files.slice(0, 2).entries()) {
    const [resolved] = await restored.resolve([file]);
    assert.equal(resolved!.path, join(directory, file.id, name));
    assert.equal(await readFile(resolved!.path, "utf8"), contents[index]);
  }
  const renamed = await upload(restored, contents[short]!, "Another name.txt");
  assert.equal(renamed.id, prefix);
  assert.equal(await readFile(join(directory, renamed.id, renamed.name), "utf8"), contents[short]);
  const hinted = await upload(restored, contents[short]!, "data.custom");
  const generic = await upload(restored, contents[short]!, "data.custom", "");
  assert.notEqual(hinted.mimeType, generic.mimeType);
  assert.equal(attachmentKey(hinted), attachmentKey(generic));
  const signed = await restored.draft(hinted);
  assert.equal(await restored.canPreviewDraft({ ...signed, mimeType: generic.mimeType }), false);
  await assert.rejects(restored.resolve([{ ...renamed, name: "../outside.txt" }]), /Invalid attachment filename/);

  await rm(join(directory, prefix), { recursive: true });
  await rm(join(directory, prefix + ".sha256"));
  assert.deepEqual(await upload(restored, contents[collision]!), files[collision]);
});

hostTest("a native-only future provider cannot receive unsupported reference attachments",async (t, { startDaemon, connect, stage }) => {
  const dataDir=await mkdtemp(join(tmpdir(),"unimux-native-only-"));
  const provider:Provider={id:"native-only",name:"Native only",capabilities:{attachments:{nativeMimeTypes:["image/png"]}},
    probe:async()=>({available:true}),open:async()=>{throw new Error("Unsupported request must not open a provider")}};
  const daemon=await startDaemon({dataDir,port:0},[provider]);
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  const client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:provider.id,cwd:dataDir});
  const path=join(dataDir,"notes.txt");await writeFile(path,"test");
  const file=await stage(client, path);
  await assert.rejects(client.rpc("session.send",{sessionId,clientMessageId:"reference",text:"open",attachments:[file]}),/does not support the selected attachments/);
});
