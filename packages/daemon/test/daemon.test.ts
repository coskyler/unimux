import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { SessionSnapshot, SessionSummary } from "@unimux/protocol";
import { startDaemon } from "../src/daemon.js";
import type { Provider } from "../src/providers/types.js";
import { connect } from "./client.js";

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
          turn.update({ type: "message.delta", itemId: "reply", delta: "Before approval. " });
          const response = await turn.request({
            kind: "approval", title: "Run a command?",
            choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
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

test("authenticates, reconnects to pending work, deduplicates prompts, and resumes saved sessions", async (t) => {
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
  const { id } = await first.rpc<SessionSummary>("session.create", { provider: "fake", cwd: dataDir });
  const session = { sessionId: id };
  await first.rpc("session.subscribe", session);
  const prompt = { ...session, clientMessageId: "original", text: "Finish." };
  const turn = await first.rpc<{ turnId: string }>("session.send", prompt);
  await first.event(({ type }) => type === "request.opened");
  first.close();

  const second = await connect(daemon.discovery);
  const snapshot = await second.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal(snapshot.session.status, "waiting");
  assert.equal(snapshot.partialMessages[0]?.text, "Before approval. ");
  const requestId = snapshot.pendingRequests[0]?.id;
  assert.ok(requestId);
  assert.deepEqual(await second.rpc("session.send", prompt), turn);
  await assert.rejects(second.rpc("session.send", { ...prompt, text: "different" }), /different prompt/);
  await assert.rejects(second.rpc("session.respond", { ...session, requestId, response: { choice: "bad" } }), /offered/);
  await second.rpc("session.respond", { ...session, requestId, response: { choice: "yes" } });
  await second.event((event) => event.type === "session.status" && event.outcome === "completed");
  assert.ok(second.events.every((event, index, events) => event.sequence > (events[index - 1]?.sequence ?? snapshot.sequence)));
  await daemon.close();

  restarted = await startDaemon(config, providers);
  const third = await connect(restarted.discovery);
  const history = await third.rpc<SessionSnapshot>("session.subscribe", session);
  assert.equal(history.session.status, "idle");
  assert.ok(history.timeline.some((event) => event.type === "message.assistant" && event.text === "Before approval. Finish."));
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
