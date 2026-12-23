import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import type { Discovery } from "../src/transport/auth.js";
import { connect } from "./client.js";

test("crash recovery interrupts overlapping tools even between foreground turns", async t => {
  const store = new SessionStore(":memory:");
  const at = new Date().toISOString();
  const output = "large output ".repeat(2000);
  for (const turnId of ["main", null]) {
    const sessionId = turnId ?? "between";
    const session: SessionSummary = { id: sessionId, createdAt: at, updatedAt: at, loginId: "fixture",
      cwd: process.cwd(), status: turnId ? "running" : "idle", turnId };
    store.create(session);
    store.record(session, [
      { type: "tool.updated", sessionId, turnId: "wake", itemId: "run", name: "test", output,
        status: "running", sequence: 1, at },
      { type: "activity.updated", sessionId, turnId: turnId ?? "wake", itemId: "plan", name: "plan",
        category: "plan", status: "running", sequence: 2, at },
    ], 2);
  }
  const manager = new SessionManager(new ProviderRegistry([]), store);
  t.after(async () => { await manager.shutdown(); store.close(); });
  for (const id of ["main", "between"]) {
    const { session, timeline } = manager.snapshot(id);
    assert.equal(session.status, "idle");
    assert.deepEqual(timeline.flatMap(item => item.type === "tool.updated" || item.type === "activity.updated"
      ? [[item.turnId, item.sequence, item.revision, item.status]] : []),
      [["wake", 1, 3, "interrupted"], [id === "main" ? "main" : "wake", 2, 4, "interrupted"]]);
    assert.equal(store.activeItems(id).length, 0);
    const tool = store.item(id, "activity:wake:run");
    assert.ok(tool?.type === "tool.updated");
    assert.equal(tool.output, output);
  }
});

test("a hard daemon exit clears pending approvals, interrupts the turn, and never resubmits it", { timeout: 10_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-crash-"));
  const hosts: Array<{ child: ReturnType<typeof fork>; exit: Promise<unknown> }> = [];
  t.after(async () => {
    for (const { child, exit } of hosts) {
      if (child.connected) child.send("close");
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const timer = setTimeout(() => child.kill(), 1500);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
      }
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  const fixture = fileURLToPath(new URL("./fixtures/crash-host.js", import.meta.url));

  async function spawnHost() {
    const child = fork(fixture, [dataDir], { windowsHide: true });
    const exit = once(child, "exit");
    hosts.push({ child, exit });
    await Promise.race([
      once(child, "message"),
      exit.then(() => { throw new Error("Fixture daemon exited before startup"); }),
    ]);
    const discovery = JSON.parse(await readFile(join(dataDir, "discovery.json"), "utf8")) as Discovery;
    return { child, exit, client: await connect(discovery), discovery };
  }

  const first = await spawnHost();
  const { id: sessionId } = await first.client.rpc<SessionSummary>("session.create", { loginId: "fixture", cwd: dataDir });
  await first.client.rpc("session.subscribe", { sessionId });
  const prompt = { sessionId, clientMessageId: "first", text: "wait" };
  const original = await first.client.rpc<{ turnId: string }>("session.send", prompt);
  await first.client.event(({ type }) => type === "request.opened");
  first.child.kill("SIGKILL");
  await first.exit;

  const second = await spawnHost();
  assert.notEqual(first.discovery.instanceId, second.discovery.instanceId);
  const snapshot = await second.client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "idle");
  assert.equal(snapshot.pendingRequests.length, 0);
  assert.equal(snapshot.timeline.filter((item): item is Extract<typeof item,{type:"message.assistant"}> => item.type === "message.assistant" && !!item.streaming).length, 0);
  assert.ok(snapshot.timeline.some((event) => event.type === "session.status" &&
    event.turnId === original.turnId && event.outcome === "interrupted"));
  const tools = snapshot.timeline.flatMap((event) => event.type === "tool.updated" && event.turnId === original.turnId
    ? [[event.itemId, event.status]] : []);
  assert.deepEqual(tools, [
    ["done", "completed"], ["pending", "interrupted"],
  ]);
  assert.deepEqual(await second.client.rpc("session.send", prompt), original);

  await second.client.rpc("session.send", { sessionId, clientMessageId: "second", text: "next" });
  await second.client.event((event) => event.type === "message.assistant" && event.text === "native-crash-thread");
});
