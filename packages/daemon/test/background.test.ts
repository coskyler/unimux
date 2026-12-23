import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type BackgroundWork, type SessionEvent, type SessionSnapshot, type SessionSummary } from "@unimux/daemon-protocol";
import { ClaudeBackgroundWork } from "../src/services/agent/providers/claude/background.js";
import { ClaudeRuntimeSafety } from "../src/services/agent/providers/claude/runtime-safety.js";
import { codexProvider } from "../src/services/agent/providers/codex/adapter.js";
import { CodexBackgroundWork } from "../src/services/agent/providers/codex/background.js";
import { hostTest } from "./fixtures/host-test.js";
import { ProviderRegistry } from "../src/services/agent/providers/registry.js";
import { SessionManager } from "../src/services/agent/sessions/manager.js";
import { SessionStore } from "../src/services/agent/sessions/store.js";
import type { Provider, ProviderConfig } from "../src/services/agent/providers/types.js";

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.ok(predicate(), "Timed out waiting for background state");
}

test("a late Claude roster cannot hide a resumed task or discharge its notification", () => {
  const updates: BackgroundWork[] = [];
  const observer = new ClaudeBackgroundWork(work => updates.push(work), () => async () => {});
  const safety = new ClaudeRuntimeSafety();
  const emit = (subtype: string, data: Record<string, unknown>) => {
    const frame = { type: "system", subtype, ...data } as SDKMessage;
    observer.observe(frame, () => undefined);
    safety.observe(frame);
  };
  const current = { task_id: "build", run_id: "2", task_type: "local_bash", description: "Build" };
  const old = { ...current, run_id: "1" };
  emit("background_tasks_changed", { tasks: [current] });
  emit("background_tasks_changed", { tasks: [old] });
  emit("background_tasks_changed", { tasks: [{ ...old, ambient: true }] });
  assert.equal(updates.at(-1)?.status, "running");
  assert.equal(updates.at(-1)?.canStop, true);
  emit("background_tasks_changed", { tasks: [] });
  emit("task_notification", { ...old, status: "completed" });
  emit("session_state_changed", { state: "idle" });
  assert.equal(safety.canRelease(), false);
  assert.equal(updates.at(-1)?.status, "finishing");
  emit("task_notification", { ...current, status: "completed" });
  emit("session_state_changed", { state: "idle" });
  assert.equal(safety.canRelease(), true);
  assert.equal(updates.at(-1)?.status, "completed");
});

test("Claude roster changes can hide and restore an ordinary task without changing its identity", () => {
  const updates: BackgroundWork[] = [];
  const observer = new ClaudeBackgroundWork(work => updates.push(work), () => async () => {});
  const roster = (ambient: boolean) => observer.observe({
    type: "system", subtype: "background_tasks_changed",
    tasks: [{ task_id: "task", run_id: "1", task_type: "local_agent", description: "Review", ambient }],
  } as SDKMessage, () => undefined);
  roster(true);
  assert.equal(updates.length, 0);
  roster(false);
  assert.equal(updates.at(-1)?.canStop, true);
  roster(true);
  assert.equal(updates.at(-1)?.canStop, undefined);
  roster(false);
  assert.deepEqual(updates.map(work => work.status), ["running", "unconfirmed", "running"]);
  assert.equal(updates.at(-1)?.canStop, true);
  assert.equal(new Set(updates.map(work => work.id)).size, 1);
});

test("Claude roster absence awaits authoritative completion and resumed runs do not accept old task events", async () => {
  const updates: BackgroundWork[] = [];
  const stops: string[] = [];
  const observer = new ClaudeBackgroundWork(work => updates.push(work), () => async taskId => { stops.push(taskId); });
  const emit = (event: Record<string, unknown>) => observer.observe({ type: "system", ...event } as SDKMessage,
    toolId => toolId === "launch" ? { turnId: "foreground", command: "echo fixture" } : undefined);
  emit({ subtype: "task_started", task_id: "task", run_id: "1", task_type: "local_bash", is_backgrounded: false, tool_use_id: "launch", description: "Fixture" });
  assert.equal(updates.length, 0, "foreground tasks aren't duplicated");
  emit({ subtype: "background_tasks_changed", tasks: [{ task_id: "task", run_id: "1", task_type: "local_bash", description: "Fixture" }, { task_id: "ambient", task_type: "local_bash", ambient: true }] });
  const firstId = updates.at(-1)!.id;
  assert.equal(updates.at(-1)!.originTurnId, "foreground");
  assert.equal(updates.at(-1)!.canStop, true);
  const stopping = observer.stop(firstId);
  await until(() => stops.length === 1);
  emit({ subtype: "background_tasks_changed", tasks: [] });
  await stopping;
  assert.equal(updates.at(-1)!.status, "finishing");
  emit({ subtype: "task_notification", task_id: "task", run_id: "1", status: "stopped", summary: "Stopped by user" });
  assert.equal(updates.at(-1)!.id, firstId);
  assert.equal(updates.at(-1)!.status, "interrupted");
  assert.equal(updates.at(-1)!.canStop, undefined);
  await assert.rejects(observer.stop(firstId), /no longer/);
  emit({ subtype: "task_started", task_id: "task", run_id: "2", task_type: "local_agent", is_backgrounded: true, description: "Resumed" });
  const secondId = updates.at(-1)!.id;
  assert.notEqual(firstId, secondId);
  emit({ subtype: "task_notification", task_id: "task", run_id: "1", status: "completed", summary: "Late old event" });
  assert.equal(updates.at(-1)!.id, secondId);
  assert.equal(updates.at(-1)!.status, "running");
  observer.close();
  assert.equal(updates.at(-1)!.status, "unconfirmed");
});

test("Codex child and terminal lifecycles are independent of the foreground, and stop is scoped to native work", async () => {
  const updates: BackgroundWork[] = [];
  const calls: { method: string; params: unknown }[] = [];
  let inventory = [{ processId: "native-terminal", itemId: "command", command: "echo fixture" }];
  const observer = new CodexBackgroundWork({
    closed: false,
    async request(method, params) {
      calls.push({method,params});
      const input = params as {threadId: string; processId?: string};
      if (method === "thread/backgroundTerminals/list") return { data: input.threadId === "root" ? inventory : [], nextCursor: null };
      if (method === "thread/backgroundTerminals/terminate") {
        assert.deepEqual(input,{ threadId:"root", processId:"native-terminal" });
        inventory = [];
        return { terminated: true };
      }
      return {};
    },
  }, "root", () => ["root","child"], work => updates.push(work));
  try {
    observer.observe("root","turn/started",{turn:{id:"native-main"}});
    observer.observe("root","item/started",{turnId:"native-main",item:{type:"commandExecution",id:"command",processId:"native-terminal"}},"foreground");
    observer.childStarted("child",undefined,"foreground","Review");
    observer.observe("child","turn/started",{turn:{id:"native-child"}});
    await delay(150);
    assert.equal(updates.filter(w => w.kind === "command").length,0,"in-flight foreground commands are not background tasks");
    observer.observe("root","turn/completed",{turn:{id:"native-main",status:"completed"}});
    await until(()=>updates.some(w=>w.kind==="command"));
    const command = updates.find(w=>w.kind==="command")!;
    assert.equal(command.originTurnId,"foreground");
    const child = updates.findLast(w=>w.kind==="subagent")!;
    assert.equal(child.canStop,true);
    assert.equal(child.status,"running");
    observer.observe("child","turn/completed",{turn:{id:"native-child",status:"completed"}});
    assert.equal(updates.findLast(w=>w.kind==="subagent")!.status,"completed");
    observer.observe("child","turn/started",{turn:{id:"native-child"}});
    assert.equal(updates.findLast(w=>w.kind==="subagent")!.status,"completed","late start cannot reopen a completed native turn");
    observer.collaboration({ type: "collabAgentToolCall", agentsStates: { child: { status: "completed", message: "Finished review" } } });
    assert.equal(updates.findLast(w=>w.kind==="subagent")!.progress, "Finished review");
    observer.observe("child","turn/started",{turn:{id:"next-child"}});
    observer.collaboration({ type: "subAgentActivity",kind:"interrupted",agentThreadId:"child" });
    assert.equal(updates.findLast(w=>w.kind==="subagent")!.status,"interrupted");
    await observer.stop(command.id);
    assert.equal(updates.findLast(w=>w.kind==="command")!.status,"interrupted");
    await assert.rejects(observer.stop(command.id),/no longer/);
    assert.ok(calls.every(call => (call.params as { threadId?: string }).threadId !== "unowned"));
  } finally { observer.close(); }
});

hostTest("background records remain in canonical session history after the foreground turn, reconnect and restart", async (t, { startDaemon, connect }) => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-background-"));
  let config: ProviderConfig | undefined;
  let work: BackgroundWork | undefined;
  const provider: Provider = {
    id:"fixture",name:"Fixture",async probe(){return {available:true};},
    async open(input) {
      config = input;
      let closed = false;
      return {
        get closed(){return closed;},
        async run(_, turn) {
          work={id:"background-one",kind:"subagent",title:"Review work",status:"running",startedAt:new Date().toISOString(),originTurnId:turn.turnId,canStop:true};
          input.onBackgroundWork?.(work);
          return {outcome:"completed"};
        },
        async stopBackgroundWork(id) {
          assert.equal(id,work?.id);
          work={...work!,status:"interrupted",canStop:undefined,endedAt:new Date().toISOString()};
          input.onBackgroundWork?.(work);
        },
        async interrupt(){}, async close(){closed=true;},
      };
    },
  };
  let daemon = await startDaemon({dataDir:dir,port:0},[provider]);
  t.after(async()=>{await daemon.close();await rm(dir,{recursive:true,force:true});});
  let client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:"fixture",cwd:dir});
  await client.rpc("session.subscribe",{sessionId});
  const {turnId}=await client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId:"prompt",text:"Start"});
  await client.event(e=>e.type==="session.status"&&e.outcome==="completed");
  client.close();
  client=await connect(daemon.discovery);
  let snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  assert.equal(snapshot.session.status,"idle");
  const original=snapshot.timeline.find(item=>item.type==="background.updated");
  assert.ok(original?.type==="background.updated");
  assert.equal(original.turnId,turnId);
  assert.equal(original.work.status,"running");
  const {id:other}=await client.rpc<SessionSummary>("session.create",{loginId:"fixture",cwd:dir});
  await assert.rejects(client.rpc("session.background.stop",{sessionId:other,workId:original.work.id}),/no longer/);
  await client.rpc("session.background.stop",{sessionId,workId:original.work.id});
  snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const stopped=snapshot.timeline.find(item=>item.id===original.id);
  assert.ok(stopped?.type==="background.updated");
  assert.equal(stopped.work.status,"interrupted");
  assert.equal(stopped.sequence,original.sequence);
  const later:BackgroundWork={id:"second",kind:"command",title:"Later",status:"running",canStop:true,startedAt:new Date().toISOString()};
  config!.onBackgroundWork?.(later);
  await client.rpc("session.close", { sessionId });
  const afterClose = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  const closedWork = afterClose.timeline.find(item => item.type === "background.updated" && item.work.id === "second");
  assert.ok(closedWork?.type === "background.updated");
  assert.equal(closedWork.work.status, "unconfirmed");
  assert.equal(closedWork.work.canStop, undefined);
  client.close();
  await daemon.close();
  daemon=await startDaemon({dataDir:dir,port:0},[provider]);
  client=await connect(daemon.discovery);
  snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const retired=snapshot.timeline.find(item=>item.type==="background.updated"&&item.work.id==="second");
  assert.ok(retired?.type==="background.updated");
  assert.equal(retired.work.status,"unconfirmed");
  assert.equal(retired.work.canStop,undefined);
  client.close();
});


hostTest("Codex app server reports live native work after the root completes, and stops each task independently", async (t, { startDaemon, connect }) => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-background-native-"));
  const fixture = fileURLToPath(new URL("./fixtures/fake-codex.js", import.meta.url));
  const daemon = await startDaemon({ dataDir: dir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{turnId:string}>("session.send", { sessionId, clientMessageId: "launch", text: "visible background" });
  await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  await client.event(e => e.type === "background.updated" && e.work.kind === "command" && e.work.status === "running");
  let snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "idle");
  const work = snapshot.timeline.filter(item => item.type === "background.updated");
  assert.equal(work.length, 2);
  assert.ok(work.every(item => item.turnId === turnId && item.work.canStop));
  for (const item of work) await client.rpc("session.background.stop", { sessionId, workId: item.work.id });
  snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.session.status, "idle");
  assert.ok(snapshot.timeline.filter(item => item.type === "background.updated").every(item => item.work.status === "interrupted"));
  client.close();
});


test("old active background work is selected even outside the current history page", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-background-history-"));
  const store = new SessionStore(join(dir, "sessions.sqlite"));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const at = new Date().toISOString();
  const session: SessionSummary = { id: "session", loginId: "fixture", cwd: dir, status: "idle", turnId: null, createdAt: at, updatedAt: at };
  store.create(session);
  const events: SessionEvent[] = [{
    type: "background.updated", sessionId: session.id, sequence: 1, at, turnId: "launch",
    work: { id: "old-task", kind: "command", title: "Old task", status: "running", startedAt: at, canStop: true, originTurnId: "launch" },
  }];
  events.push({ type: "session.status", sessionId: session.id, status: "idle", sequence: 2, at, turnId: "launch", outcome: "completed" });
  for (let i = 3; i <= 120; i++) events.push({ type: "message.user", sessionId: session.id, sequence: i, at,
    turnId: `turn-${i}`, clientMessageId: `msg-${i}`, text: "Later message" });
  store.record(session, events, events.length);
  assert.equal(store.history(session.id).timeline.some(item => item.id === "background:old-task"), false);
  assert.equal(store.activeItems(session.id).find(item => item.id === "background:old-task")?.sequence, 1);
  const manager = new SessionManager(new ProviderRegistry([]), store);
  t.after(() => manager.shutdown());
  const snapshot = manager.snapshot(session.id);
  assert.ok(!snapshot.timeline.some(item => item.type === "session.status"));
  assert.deepEqual(snapshot.latestFinishedTurn, { turnId: "launch", outcome: "completed", sequence: 2 });
  assert.equal(store.activeItems(session.id).length, 0);
  const recovered = store.item(session.id, "background:old-task");
  assert.ok(recovered?.type === "background.updated");
  assert.equal(recovered.sequence, 1);
  assert.ok(recovered.revision > events.length);
  assert.equal(snapshot.sequence, recovered.revision);
  assert.equal(recovered.work.status, "unconfirmed");
  assert.equal(recovered.work.canStop, undefined);
});

hostTest("only awaited work holds a successful completion through parent delivery", async (t, { startDaemon, connect, control }) => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-await-"));
  let config!: ProviderConfig;
  const done = Promise.withResolvers<void>();
  const start = new Date().toISOString();
  const task = (id: string, kind: BackgroundWork["kind"]): BackgroundWork =>
    ({id, kind, title:id, status:"running", startedAt:start});
  const terminal = task("build","command"), server = task("server","command"), reviewer = task("review","subagent");
  const provider: Provider = {cliOverrides: { "tasks wait": true }, id:"fixture",name:"Fixture",probe:async()=>({available:true,detail:"fixture"}),
    async open(c) {
      config = c;
      return {closed:false, async run() {
        for (const work of [terminal,server,reviewer]) c.onBackgroundWork?.(work);
        await done.promise;
        return {outcome:"completed"};
      }, async interrupt(){}, async close(){}};
    }};
  const daemon = await startDaemon({dataDir:dir,port:0},[provider]);
  t.after(async()=>{await daemon.close();await rm(dir,{force:true,recursive:true});});
  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const {id: sessionId} = await client.rpc<SessionSummary>("session.create", {loginId:"fixture",cwd:dir});
  const snapshot = () => client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  await snapshot();
  await client.rpc("session.send",{sessionId,clientMessageId:"prompt",text:"Build and review"});
  await client.event(e => e.type === "background.updated" && e.work.id === reviewer.id);
  assert.equal((await local.rpc<BackgroundWork[]>("session.background.list",{sessionId})).length,3);
  await local.rpc("session.background.await",{sessionId,workId:terminal.id,waiting:true});
  done.resolve();
  await client.event(e => e.type === "session.status" && !!e.outcome);
  assert.equal((await snapshot()).latestFinishedTurn,undefined);
  assert.equal((await snapshot()).workState,"working");
  config.onBackgroundWork?.({...reviewer,status:"completed"});
  const wake = async (id:string) => {
    const finished = Promise.withResolvers<void>();
    config.openTurn!(async context=>{
      config.backgroundReported!(id);
      context.update({type:"message.completed",itemId:id,text:id});
      finished.resolve();
      return {outcome:"completed"};
    });
    await finished.promise;
    await snapshot();
  };
  await wake(reviewer.id);
  assert.equal((await snapshot()).latestFinishedTurn,undefined);
  config.onBackgroundWork?.({...terminal,status:"completed"});
  assert.equal((await snapshot()).latestFinishedTurn,undefined);
  assert.equal((await snapshot()).workState,"working");
  await wake(terminal.id);
  assert.ok((await snapshot()).latestFinishedTurn);
  assert.equal((await snapshot()).workState,"idle");
  const remaining = await local.rpc<BackgroundWork[]>("session.background.list",{sessionId});
  assert.deepEqual(remaining.map(w=>w.id),[server.id]);
});

for (const first of ["prompt", "wake"] as const) test(`overlapping turns stay working when the ${first} finishes first`, async t => {
  const store = new SessionStore(":memory:");
  const prompt = Promise.withResolvers<void>();
  const wake = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<ProviderConfig>();
  const provider: Provider = {id:"fixture", name:"Fixture", async probe() { return {available:true}; },
    async open(config) {
      return {closed:false, async interrupt(){}, async close(){}, async run() {
        opened.resolve(config);
        await prompt.promise;
        return {outcome:"completed"};
      }};
    }};
  const manager = new SessionManager(new ProviderRegistry([provider]), store);
  t.after(async () => { prompt.resolve(); wake.resolve(); await manager.shutdown(); store.close(); });
  const {id} = await manager.create({loginId:"fixture", cwd:process.cwd()});
  const outcomes: SessionEvent[] = [];
  manager.listen(event => { if (event.type === "session.status" && event.outcome) outcomes.push(event); });
  await manager.send(id,"prompt","go");
  const runtime = await opened.promise;
  runtime.openTurn!(async () => { await wake.promise; return {outcome:"completed"}; });
  (first === "prompt" ? prompt : wake).resolve();
  await until(() => outcomes.length === 1);
  assert.equal(outcomes[0]!.workState, "working");
  assert.equal(manager.snapshot(id).latestFinishedTurn, undefined);
  assert.equal(manager.list({})[0]?.workState, "working");
  assert.equal(manager.list({})[0]?.unread, false);
  (first === "prompt" ? wake : prompt).resolve();
  await until(() => outcomes.length === 2);
  assert.equal(outcomes[1]!.workState, "idle");
  assert.equal(manager.snapshot(id).latestFinishedTurn?.sequence, outcomes[1]!.sequence);
  assert.equal(manager.list({})[0]?.unread, true);
});

test("a deferred turn settles once when its last wait clears without a new turn", async t => {
  const store = new SessionStore(":memory:");
  const events: SessionEvent[] = [];
  let runtime!: ProviderConfig;
  const work: BackgroundWork = { id:"review", title:"Review", kind:"subagent", status:"running", startedAt:new Date().toISOString() };
  const provider: Provider = { id:"fixture", name:"Fixture", async probe() { return { available:true }; },
    async open(config) {
      runtime = config;
      return { closed:false, async interrupt(){}, async close(){}, async run() {
        config.onBackgroundWork!(work);
        return { outcome:"completed" };
      } };
    } };
  const manager = new SessionManager(new ProviderRegistry([provider]), store);
  t.after(async () => { await manager.shutdown(); store.close(); });
  manager.listen(e => events.push(e));
  const {id} = await manager.create({loginId:"fixture", cwd:process.cwd()});
  const {turnId} = await manager.send(id,"prompt","go");
  await until(() => events.some(e => e.type === "session.status" && !!e.outcome));
  const held = manager.snapshot(id);
  assert.equal(held.workState, "working");
  assert.equal(held.latestFinishedTurn, undefined);
  assert.equal(manager.list({})[0]?.workState, "working");
  assert.equal(manager.list({})[0]?.unread, false);
  runtime.onBackgroundWork!({...work, status:"completed"});
  assert.equal(manager.snapshot(id).workState, "working");
  runtime.backgroundReported!(work.id);
  const released = manager.snapshot(id);
  assert.equal(released.workState, "idle");
  assert.deepEqual(released.latestFinishedTurn, {turnId, outcome:"completed", sequence:released.sequence});
  manager.markRead(id, held.sequence);
  assert.equal(manager.list({})[0]?.unread, true);
  manager.markRead(id, released.sequence);
  assert.equal(manager.list({})[0]?.unread, false);
  assert.equal(released.timeline.filter(item => item.type === "session.status").length, 1);
  assert.equal(released.timeline.find(item => item.type === "session.status")?.sequence, held.sequence);
  runtime.backgroundReported!(work.id);
  assert.equal(manager.snapshot(id).sequence, released.sequence);
  assert.equal(events.at(-1)?.workState, "idle");
});
