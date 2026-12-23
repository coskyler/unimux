import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderAuthState, ProviderDetails, ProviderCommand, SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import { hostTest } from "./fixtures/host-test.js";
import { codexActivity } from "../src/services/agent/providers/codex/activity.js";
import { codexProvider } from "../src/services/agent/providers/codex/adapter.js";
import { codexCatalog } from "../src/services/agent/providers/codex/catalog.js";
import { CodexRpc } from "../src/services/agent/providers/codex/rpc.js";
import { codexPermissionBaseline, CodexPermissions, codexPermissionChoices } from "../src/services/agent/providers/codex/permissions.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex.js", import.meta.url));

test("Codex can confirm a late shutdown only after the launcher's child releases the App Server pipes", { timeout: 8000 }, async t => {
  const server = `
    process.on("SIGTERM", () => {});
    process.stdin.once("data", data => {
      process.stdout.write(JSON.stringify({id: JSON.parse(data).id, result: process.pid}) + "\\n");
    });
    setTimeout(() => process.exit(0), 8000);
  `;
  // On Windows an ordinary child belongs to its launcher's job and exits
  // with it. Keep the server independent so the fixture really holds the pipes.
  const rpc = new CodexRpc(process.execPath, process.cwd(), ["-e", `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}], {
      stdio: "inherit", detached: true, windowsHide: true,
    });
    process.on("SIGTERM", () => {});
  `]);
  const pid = await rpc.request("ping") as number;
  let stopped = false;
  t.after(() => {
    if (stopped) return;
    try { process.kill(pid, "SIGKILL"); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); }
  });
  await assert.rejects(rpc.close(), /confirm.*shutdown/i);
  process.kill(pid, "SIGKILL");
  stopped = true;
  await rpc.close();
});

test("Codex shutdown escalates when the server ignores EOF and termination", { timeout: 4000 }, async t => {
  const rpc = new CodexRpc(process.execPath, process.cwd(), ["-e", `
    process.on("SIGTERM", () => {});
    process.stdin.once("data", data => {
      process.stdout.write(JSON.stringify({id: JSON.parse(data).id, result: process.pid}) + "\\n");
    });
    setTimeout(() => process.exit(1), 8000);
  `]);
  const pid = await rpc.request("ping") as number;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closing = rpc.close();
  assert.equal(closing, rpc.close());
  t.mock.timers.tick(3000);
  await closing;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

for (const outcome of ["completed", "denied", "failed", "interrupted"] as const) {
  test(`a Codex child report during preflight respects the foreground outcome (${outcome})`, { timeout: 5000 }, async t => {
    const events: string[] = [];
    const child = Promise.withResolvers<string>();
    const settled = new Set<string>();
    const report = Promise.withResolvers<string>();
    const context = {
      signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
    };
    let submitting = false;
    const provider = codexProvider(process.execPath, [fixture, "--review-on-config"]);
    const runtime = await provider.open({
      cwd: process.cwd(),
      onBackgroundWork(work) { if (submitting && work.status === "completed") child.resolve(work.id); },
      backgroundReported(id) { settled.add(id); },
      openTurn(run) {
        events.push("report");
        void run({ ...context, turnId: "continuation" }).then(result => report.resolve(result.outcome), report.reject);
        return true;
      },
    });
    t.after(() => runtime.close());
    assert.equal((await runtime.run("dispatch reviewer", { ...context, turnId: "parent" })).outcome, "completed");
    submitting = true;
    const denied = outcome === "denied";
    const prompt = outcome === "failed" ? "rate limit failure" : outcome === "interrupted" ? "interrupted turn" : "previous command";
    const turn = runtime.run(prompt, {
      ...context, turnId: "foreground", saveSessionId() { events.push("prompt"); },
      settings: { model: "model", options: denied ? { permissions: "askUntrusted" } : {} },
    });
    const taskId = await child.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
    await runtime.commands!(); // Complete the fixture's delayed policy read.
    assert.equal((await turn).outcome, denied ? "failed" : outcome);
    if (outcome === "failed" || outcome === "interrupted") {
      assert.ok(settled.has(taskId), "the child must not keep a stopped chat working");
      await runtime.run("previous command", { ...context, turnId: "unrelated" });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(events, ["prompt"]);
      return;
    }
    assert.equal(await report.promise, "completed");
    assert.deepEqual(events, denied ? ["report"] : ["prompt", "report"]);
  });
}

test("Codex waits for a wake during login verification and checks the login again before submission", { timeout: 5000 }, async t => {
  const events: string[] = [];
  const checking = Promise.withResolvers<void>();
  const context = {
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  };
  const provider = codexProvider(process.execPath, [fixture, "--credit", "--wake-on-verify"], {
    loginId: "codex", verify() { events.push("verified"); if (events.includes("wake")) checking.resolve(); },
  });
  const runtime = await provider.open({
    cwd: process.cwd(),
    openTurn(run) {
      events.push("wake");
      void run({ ...context, turnId: "wake" }).then(result => events.push(result.outcome));
      return true;
    },
  });
  t.after(() => runtime.close());
  const turn = runtime.run("previous command", { ...context, turnId: "prompt", saveSessionId() { events.push("sent"); } });
  await checking.promise;
  await new Promise(resolve => setImmediate(resolve));
  const steering = { turnId: "prompt", clientMessageId: "next", report() {} };
  await assert.rejects(runtime.steer!("new instruction", steering), /not accepting steering/);
  await runtime.interrupt("prompt");
  await runtime.commands!(); // The fixture ends the wake on this request.
  assert.equal((await turn).outcome, "completed");
  assert.deepEqual(events, ["verified", "wake", "verified", "completed", "verified", "sent"]);
});

test("Codex retains explicit interruption even when a terminal exits nonzero", () => {
  const item = { id: "cmd", type: "commandExecution", exitCode: 130 };
  const stopped = codexActivity({ ...item, status: "interrupted" }, true);
  const failed = codexActivity(item, true);
  assert.ok(stopped?.type === "tool.updated" && stopped.status === "interrupted");
  assert.ok(failed?.type === "tool.updated" && failed.status === "failed");
});

function selectChoices(details: ProviderDetails, id: string) {
  const option = details.models[0]?.options.find(o => o.id === id);
  return option?.type === "select" ? option.choices : [];
}

hostTest("Codex separates retried response streams from independent partial and async messages", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-stream-retry-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", {loginId: "codex", cwd: dataDir});
  await client.rpc("session.subscribe", {sessionId});
  for (const text of ["silent stream retry", "announced stream retry", "unrelated stream retry", "late completion", "late delta"]) {
    const { turnId } = await client.rpc<{turnId: string}>("session.send", {sessionId, text, clientMessageId: text});
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
    const { timeline } = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
    const messages = timeline.filter(m => m.type === "message.assistant").filter(m => m.turnId === turnId);
    if (text === "late completion") {
      assert.deepEqual(messages.map(m => m.text), ["Final one", "Final two"]);
      assert.ok(messages.every(m => !m.interrupted && !m.superseded));
      continue;
    }
    if (text === "late delta") {
      assert.deepEqual(messages.map(m => m.text), ["Opening words continued", "Final two"]);
      assert.equal(messages[0]?.interrupted, true);
      assert.ok(messages.every(m => !m.superseded));
      continue;
    }
    if (text === "unrelated stream retry") {
      assert.equal(messages[0]?.text, "Genuine unfinished reply continued");
      assert.equal(messages[0]?.interrupted, true);
      assert.ok(messages.every(m => !m.superseded));
      continue;
    }
    assert.deepEqual(messages.map(m => [m.text, !!m.interrupted, !!m.superseded]), [
      ["Independent reply", false, false],
      ["A partial answer", true, false],
      ["An async reply", true, false],
      ["Abandoned text", true, true],
      ["Recovered answer", false, false],
    ]);
    const replaced = messages[3]!;
    assert.ok(replaced.revision < messages[4]!.sequence);
    assert.ok(client.events.some(e => e.type === "message.assistant" && e.turnId === turnId &&
      e.superseded && e.itemId === replaced.itemId && e.startSequence === replaced.sequence));
  }
});

hostTest("Codex discovers models signed out and applies shared conversation settings to the next turn", async (t, { startDaemon, connect, control }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-provider-options-"));
  const start = () => startDaemon({ dataDir, port: 0 }, [{ ...codexProvider(process.execPath, [fixture, "unimux/0.177.1", "--flex"]),
    readUsage: async () => [{ id: "secondary", label: "Weekly", shortLabel: "wk", order: 1, used: 23 }] }]);
  let daemon = await start();
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const peer = await connect(daemon.discovery);
  const auth = (action: string) => local.rpc<ProviderAuthState>("login.auth", { loginId: "codex", action });
  assert.equal((await auth("status")).status, "signed_out");
  const details = await client.rpc<ProviderDetails>("login.details", { loginId: "codex" });
  assert.deepEqual(details.models.map(m => m.id), ["fixture"]);
  assert.deepEqual(details.models[0]?.options.map(o => o.command), ["effort", "permissions", "speed", "plan"]);
  assert.deepEqual(selectChoices(details, "speed").map(t => t.id), ["normal", "priority", "flex"]);
  assert.deepEqual(selectChoices(details, "agentMode").map(m => m.id), ["agent", "plan"]);
  await assert.rejects(client.rpc("session.create", { loginId: "codex", cwd: dataDir, model: "unknown" }), /Unsupported model/);
  await assert.rejects(client.rpc("session.create", { loginId: "codex", cwd: dataDir, options: { effort: "unknown" } }), /Unsupported effort/);
  await assert.rejects(client.rpc("session.create", { loginId: "codex", cwd: dataDir, options: { speed: "fast" } }), /Unsupported speed/);
  assert.equal((await auth("start")).status, "signing_in");
  assert.equal((await auth("cancel")).status, "signed_out");
  assert.deepEqual(await client.rpc("sessions.list"), []);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await peer.rpc("session.subscribe", { sessionId });
  const settings = { model: "fixture", options: { effort: "high", speed: "flex", permissions: "autoReview", agentMode: "plan" } };
  await assert.rejects(client.rpc("session.configure", { sessionId, settings: { model: "unknown" } }), /Unsupported model/);
  await assert.rejects(client.rpc("session.configure", { sessionId, settings: { options: { effort: "unknown" } } }), /Unsupported effort/);
  await assert.rejects(client.rpc("session.configure", { sessionId, settings: { options: { permissions: "acceptEdits" } } }), /Unsupported permissions/);
  await assert.rejects(client.rpc("session.configure", { sessionId, settings: { options: { agentMode: "unknown" } } }), /Unsupported agentMode/);
  await client.rpc("session.configure", { sessionId, settings });
  await assert.rejects(client.rpc("session.configure", { sessionId, settings: { loginId: "claude" } }));
  const changed = await peer.event(event => event.type === "session.settings");
  assert.deepEqual(changed.settings, settings);
  await local.rpc("login.usage.watch", { loginId: "codex", enabled: true });
  await client.rpc("session.send", { sessionId, text: "inspect settings", clientMessageId: "one" });
  await client.rpc("session.configure", { sessionId, settings: { options: { agentMode: "agent" } } });
  const message = await peer.event(event => event.type === "message.assistant");
  await t.waitFor(() => assert.deepEqual(local.quotas.get("codex"), [{ id: "primary", label: "Session", shortLabel: "sess", order: 0, used: 42 }, { id: "secondary", label: "Weekly", shortLabel: "wk", order: 1, used: 23 }]));
  assert.equal(client.quotas.size, 0);
  const developerInstructions = (await readFile(new URL(import.meta.resolve("#agent-instructions")), "utf8")).trim();
  assert.deepEqual(JSON.parse(message.text), { developerInstructions, callerSessionId: sessionId, resumed: false, model: "fixture", effort: "high", speed: "flex", approval: "on-request", reviewer: "auto_review",
    mode: { mode: "plan", settings: { model: "fixture", reasoning_effort: "high", developer_instructions: null } } });
  await daemon.close();
  daemon = await start();
  const reopened = await connect(daemon.discovery);
  const { session } = await reopened.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(session.options?.agentMode, "agent");
  assert.equal(session.options?.effort, "high");
  assert.equal(session.loginId, "codex");
  await reopened.rpc("session.send", { sessionId, text: "inspect settings", clientMessageId: "two" });
  const next = await reopened.event(event => event.type === "message.assistant");
  const resumedSettings = JSON.parse(next.text);
  assert.equal(resumedSettings.resumed, true);
  assert.equal(resumedSettings.developerInstructions, developerInstructions);
  assert.equal(resumedSettings.callerSessionId, sessionId);
});

test("Codex discovery respects older servers, unknown versions and explicitly advertised tiers", async () => {
  for (const [version, advertised, expected] of [
    ["unimux/0.177.1", false, []], ["unimux/0.155.9", false, []], ["unknown", false, []],
    ["unimux/0.155.9", true, ["Catalog Flex"]], ["unimux/1.0.0", true, ["Catalog Flex"]],
  ] as const) {
    const args = [fixture, version, "--no-modes", ...(advertised ? ["--flex"] : [])];
    const catalog = await codexProvider(process.execPath, args).details!();
    assert.deepEqual(selectChoices(catalog, "agentMode"), []);
    assert.deepEqual(selectChoices(catalog, "speed").filter(t => t.id === "flex").map(t => t.name), expected);
  }
});

test("Codex advertises model input formats and uses the schema default only for an omitted list", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--model-inputs"]);
  const { models } = await provider.details!();
  assert.deepEqual(models.map(m => [m.id, m.attachments?.fileReferences, m.attachments?.nativeMimeTypes.includes("image/png"),
    m.attachments?.nativeMimeTypes.includes("audio/wav")]), [
    ["written", true, false, false], ["media", true, true, true], ["legacy", true, true, false],
  ]);
});

test("Codex scopes every model page to the selected backend and retains provider labels", async () => {
  for (const managed of [true, false]) {
    const backend = managed ? "managed" : "project";
    const pages: unknown[] = [];
    const details = await codexCatalog({ async request(method, params) {
      if (method === "config/read") return { config: { model_provider: "project" } };
      if (method === "configRequirements/read") return { requirements: managed ? { modelProvider: "managed" } : null };
      if (method === "collaborationMode/list") return { data: [
        { mode: "plan", name: "Design" }, { mode: "default", name: "Execute" }, { mode: null, name: "Unknown" },
      ] };
      if (method === "model/list") {
        pages.push(params);
        return { data: [{ model: "m" + pages.length, displayName: "Example",
          serviceTiers: [{ id: "default", name: "Standard", description: "Standard speed" }] }],
          nextCursor: pages.length === 1 ? "page-two" : null };
      }
      return { data: [], nextCursor: null };
    } });
    assert.deepEqual(pages, [null, "page-two"].map(cursor => ({ cursor, limit: 100, modelProvider: backend })));
    assert.deepEqual(selectChoices(details, "agentMode").map(c => [c.id, c.name]), [["agent", "Execute"], ["plan", "Design"]]);
    assert.deepEqual(selectChoices(details, "speed"), [{ id: "normal", name: "Standard", description: "Standard speed", icon: "gauge" }]);
  }
});

test("optional collaboration metadata cannot hide a verified Codex model catalog", async () => {
  for (const unavailable of [undefined, { data: null }]) {
    const details = await codexCatalog({ async request(method) {
      if (method === "collaborationMode/list") {
        if (!unavailable) throw new Error("Mode lookup failed");
        return unavailable;
      }
      if (method === "model/list") return { data: [{ model: "ready", displayName: "Ready" }], nextCursor: null };
      return { data: [], nextCursor: null };
    } });
    assert.equal(details.models[0]?.id, "ready");
    assert.deepEqual(selectChoices(details, "agentMode"), []);
  }
});

test("Codex managed defaults override project preferences only where the model advertises the selection", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--managed-options", "--configured"]);
  const { models } = await provider.details!();
  const defaults = models.map(model => [model.id, model.isDefault, model.options.find(o => o.id === "effort")?.defaultValue,
    model.options.find(o => o.id === "speed")?.defaultValue]);
  assert.deepEqual(defaults, [["fixture", false, "high", "priority"], ["host/protected", true, "deep", "burst"]]);
  const effort = models[1]!.options.find(o => o.id === "effort");
  assert.ok(effort?.type === "select");
  assert.deepEqual(effort.choices.map(c => c.id), ["high", "deep"]);
  assert.equal(effort.choices[1]?.description, "Provider's deep reasoning");
});

test("Codex lists distinct native efforts and leaves an unverified default unset", async () => {
  const { models } = await codexCatalog({ async request(method) {
    if (method === "model/list") return { data: ["xhigh", "missing"].map(id => ({
      model: id, displayName: id, defaultReasoningEffort: id,
      supportedReasoningEfforts: ["xhigh", "deep", "deep"].map(reasoningEffort => ({ reasoningEffort })),
    })), nextCursor: null };
    return {};
  } });
  assert.deepEqual(models.map(model => {
    const effort = model.options.find(o => o.role === "reasoning");
    assert.ok(effort?.type === "select" && !effort.live);
    assert.deepEqual(effort.choices.map(c => c.name), ["Extra high", "Deep"]);
    return effort.defaultValue;
  }), ["xhigh", undefined]);
});

test("Codex speed choices and defaults belong to each model, even with an unlisted configured tier", async () => {
  const provider = codexProvider(process.execPath, [fixture, "unimux/1.0.0", "--mixed-tiers"]);
  const { models } = await provider.details!();
  const speeds = models.map(model => model.options.find(o => o.id === "speed"));
  assert.deepEqual(speeds.map(o => o?.type === "select" && [o.defaultValue, o.choices.map(c => c.id)]), [
    ["burst", ["normal", "burst"]], ["normal", ["normal"]], ["flex", ["normal", "flex"]],
  ]);
  assert.deepEqual(selectChoices({ models }, "speed")[1], { id: "burst", name: "Burst", description: "Native tier", icon: "gauge" });
});

hostTest("Codex sends advertised tier IDs and clears the tier when switching to a standard-only model", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-tiers-"));
  const provider = codexProvider(process.execPath, [fixture, "unimux/1.0.0", "--mixed-tiers"]);
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", {
    loginId: "codex", cwd: dataDir, model: "one", options: { speed: "burst" },
  });
  await client.rpc("session.subscribe", { sessionId });
  const configure = (speed: string) => client.rpc("session.configure", { sessionId, settings: { model: "two", options: { speed } } });
  async function inspect(clientMessageId: string) {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "inspect settings", clientMessageId });
    const reply = await client.event(event => event.type === "message.assistant" && event.turnId === turnId);
    await client.event(event => event.type === "session.status" && event.turnId === turnId && event.outcome === "completed");
    assert.ok(reply.type === "message.assistant");
    const { model, speed } = JSON.parse(reply.text);
    return { model, speed };
  }
  assert.deepEqual(await inspect("custom"), { model: "one", speed: "burst" });
  await assert.rejects(configure("burst"), /Unsupported speed/);
  await assert.rejects(configure("flex"), /Unsupported speed/);
  await configure("normal");
  assert.deepEqual(await inspect("standard"), { model: "two", speed: "default" });
});

hostTest("Codex shares project skills and compaction but keeps native account usage local", async (t, { startDaemon, connect, control, remote }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-commands-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [{ ...codexProvider(process.execPath, [fixture]), readUsage: async () => [] }]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const commands = await client.rpc<ProviderCommand[]>("login.commands", { loginId: "codex", cwd: dataDir });
  assert.deepEqual(commands.map(({ id }) => id), ["skill:fixture-skill", "skill:clear", "skill:compact", "skill:usage", "native:compact", ...(remote ? [] : ["native:usage"])]);
  assert.deepEqual(commands.filter(command => command.kind === "skill").map(command => command.name), ["fixture-skill", "clear", "compact", "usage"]);
  assert.ok(commands.every((entry) => !("path" in entry)));
  assert.deepEqual(await client.rpc("sessions.list"), []);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const command = (id: string, text: string) => client.rpc<{ turnId: string }>("session.command", {
    sessionId, clientMessageId: id, commandId: id, text,
  });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && !!event.outcome);
  const skill = await settled((await command("skill:fixture-skill", "/fixture-skill inspect")).turnId);
  assert.ok(skill.type === "session.status" && skill.outcome === "completed");
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "skill received"));
  assert.deepEqual(await client.rpc("login.commands", { sessionId }), commands);
  if (remote) await assert.rejects(command("native:usage", "/usage"), /on the host/);
  await local.rpc("login.usage.watch", { loginId: "codex", enabled: true });
  const usage = await settled((await local.rpc<{ turnId: string }>("session.command", {
    sessionId, clientMessageId: "local-usage", commandId: "native:usage", text: "/usage",
  })).turnId);
  assert.ok(usage.type === "session.status" && usage.outcome === "completed");
  await t.waitFor(() => assert.deepEqual(local.quotas.get("codex"), [{ id: "primary", label: "Session", shortLabel: "sess", order: 0, used: 42 },
    { id: "primary", label: "Session", shortLabel: "sess", order: 0, bucket: { id: "special", name: "Special model" }, used: 15 }]));
  const response = client.events.find(event => event.type === "message.assistant" && event.turnId === usage.turnId);
  assert.ok(response?.type === "message.assistant");
  const lines = response.text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /Session.*42% used/);
  assert.match(lines[1]!, /Special model.*Session.*15% used/);
  const compact = await settled((await command("native:compact", "/compact")).turnId);
  assert.ok(compact.type === "session.status" && compact.outcome === "completed");
});

hostTest("Codex runs through WebSocket and stdio, handles requests, and recovers its native thread", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-"));
  const daemon = await startDaemon(
    { dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])], { interruptTimeoutMs: 100 },
  );
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && event.outcome !== undefined);

  const approval = await send("approve");
  const asked = await client.event((event) => event.type === "request.opened" && event.request.turnId === approval.turnId);
  assert.equal(asked.type, "request.opened");
  assert.equal(asked.request.kind, "approval");
  assert.equal(asked.request.detail?.kind, "command");
  assert.equal(asked.request.detail.command, "echo ready");
  assert.ok(asked.request.detail.cwd);
  assert.deepEqual(JSON.parse(asked.request.detail.additionalPermissions ?? ""), { fileSystem: { read: [asked.request.detail.cwd] } });
  assert.deepEqual(asked.request.choices.map(({ id, effect }) => [id, effect]), [
    ["accept", "allow"], ["acceptForSession", "allow"], ["decline", "deny"], ["cancel", "stop"],
  ]);
  await client.rpc("session.respond", { sessionId, requestId: asked.request.id, response: { choice: "accept" } });
  assert.deepEqual((await settled(approval.turnId)).type, "session.status");
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "accept"));

  const question = await send("question");
  const queried = await client.event((event) => event.type === "request.opened" && event.request.turnId === question.turnId);
  assert.equal(queried.type, "request.opened");
  await client.rpc("session.respond", { sessionId, requestId: queried.request.id, response: { answers: { color: ["Blue"] } } });
  await settled(question.turnId);
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "Blue"));

  const largeDiff = await send("large diff");
  const diffResult = await settled(largeDiff.turnId);
  assert.equal(diffResult.type === "session.status" && diffResult.outcome, "completed");
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.turnId === largeDiff.turnId &&
    event.text === "finished without a cumulative diff"));

  const interrupted = await send("interrupt");
  await client.rpc("session.interrupt", { sessionId, turnId: interrupted.turnId });
  const stopped = await settled(interrupted.turnId);
  assert.equal(stopped.type === "session.status" && stopped.outcome, "interrupted");

  const stalled = await send("stalled interrupt");
  await client.event((event) => event.type === "message.delta" && event.turnId === stalled.turnId);
  assert.deepEqual(await client.rpc("session.interrupt", { sessionId, turnId: stalled.turnId }), { accepted: true });
  const retired = await settled(stalled.turnId);
  assert.equal(retired.type === "session.status" && retired.outcome, "interrupted");
  assert.ok(client.events.some((event) => event.type === "tool.updated" && event.turnId === stalled.turnId &&
    event.itemId === "interrupted-tool" && event.status === "interrupted" && event.sequence < retired.sequence));
  const afterStop = await send("after stop");
  await settled(afterStop.turnId);
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.turnId === afterStop.turnId &&
    event.text === "resumed"));

  const crash = await send("crash");
  const failed = await settled(crash.turnId);
  assert.equal(failed.type === "session.status" && failed.outcome, "failed");
  assert.ok(client.events.some((event) => event.type === "tool.updated" && event.turnId === crash.turnId &&
    event.itemId === "failed-tool" && event.status === "failed" && event.sequence < failed.sequence));
  const resumed = await send("again");
  await settled(resumed.turnId);
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.ok(snapshot.timeline.some((event) => event.type === "message.assistant" && event.text === "resumed"));
});

hostTest("a completed direct Codex child wakes its idle parent without adding a user message", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-wake-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, {recursive:true,force:true}); });
  const client = await connect(daemon.discovery);
  const {id: sessionId} = await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  const {turnId} = await client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId:"review",text:"dispatch reviewer"});
  await client.event(e => e.type === "session.status" && e.turnId !== turnId && e.outcome === "completed");
  const {timeline} = await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const outcomes = timeline.flatMap(i => i.type === "session.status" ? [i] : []);
  assert.deepEqual(outcomes.map(i => !!i.completionDeferred), [true, false]);
  assert.deepEqual(timeline.flatMap(i => i.type === "message.user" ? [i.text] : []), ["dispatch reviewer"]);
  assert.deepEqual(timeline.flatMap(i => i.type === "message.assistant" ? [i.text] : []), ["Review dispatched","Review summarized"]);
});

hostTest("Codex approvals are scoped to the native turn and describe the precise operation", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-approvals-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { cwd: dataDir, loginId: "codex" });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
  const settled = (turnId: string) => client.event((event) => event.type === "session.status" && event.turnId === turnId && !!event.outcome);
  const request = async (turnId: string) => {
    const event = await client.event((event) => event.type === "request.opened" && event.request.turnId === turnId);
    assert.ok(event.type === "request.opened" && event.request.kind === "approval");
    return event.request;
  };
  const respond = (requestId: string) => client.rpc("session.respond", { sessionId, requestId, response: { choice: "accept" } });

  // Codex's native decline rejects the action; cancel aborts the turn.
  for (const [text, choice, outcome] of [["deny approval", "decline", "completed"], ["stop approval", "cancel", "interrupted"]] as const) {
    const { turnId } = await send(text);
    const approval = await request(turnId);
    await client.rpc("session.respond", { sessionId, requestId: approval.id, response: { choice } });
    const terminal = await settled(turnId);
    assert.equal(terminal.type === "session.status" && terminal.outcome, outcome);
    assert.ok(client.events.some(event => event.type === "message.assistant" && event.turnId === turnId && event.text === choice));
  }

  const patchTurn = await send("approve patch");
  const patch = await request(patchTurn.turnId);
  assert.equal(patch.title, "Apply file changes");
  assert.equal(patch.itemId, "patch");
  assert.deepEqual(patch.detail, { kind: "fileChange", changes: [
    { path: "settings.json", operation: "update", diff: "-before\n+after" },
  ] });
  await respond(patch.id);
  await settled(patchTurn.turnId);

  const networkTurn = await send("approve network");
  const network = await request(networkTurn.turnId);
  assert.equal(network.title, "Allow network access");
  assert.deepEqual(network.detail, { kind: "network", host: "fixture.invalid", protocol: "https" });
  assert.ok(!network.choices.some(({ id }) => id === "acceptForSession"));
  await respond(network.id);
  await settled(networkTurn.turnId);

  const largeTurn = await send("oversized patch");
  const largePatch = await request(largeTurn.turnId);
  assert.deepEqual(largePatch.detail, {kind:"fileChange", changes:[{path:"settings.json",operation:"update",diff:"x".repeat(57 * 1024)}]});
  await client.rpc("session.respond",{sessionId,requestId:largePatch.id,response:{choice:"decline"}});
  await settled(largeTurn.turnId);
  const persisted = (await client.rpc<SessionSnapshot>("session.subscribe",{sessionId})).timeline.find(item=>item.type==="request.opened" && item.request.id===largePatch.id);
  assert.ok(persisted?.type==="request.opened" && persisted.deferred && persisted.resolution);
  const page=await client.rpc<{size:number;data:string}>("session.item.read",{sessionId,itemId:persisted.id,revision:persisted.revision,offset:0});
  assert.deepEqual(JSON.parse(Buffer.from(page.data,"base64").toString("utf8")).request.detail,largePatch.detail);

  for (const text of ["missing patch", "early unrelated", "unsupported terminal input", "undisclosed subcommand"]) {
    const { turnId } = await send(text);
    await settled(turnId);
    const messages = client.events.flatMap((event) =>
      event.type === "message.assistant" && event.turnId === turnId ? [event.text] : []);
    assert.deepEqual(messages, ["cancel"]);
    assert.ok(!client.events.some((event) => event.type === "request.opened" && event.request.turnId === turnId));
  }
});

hostTest("Codex Stop waits for owned terminal cleanup and preserves previous commands", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-stop-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])],
    { interruptTimeoutMs: 1000 });
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { cwd: dataDir, loginId: "codex" });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string, clientMessageId = text) =>
    client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && !!event.outcome);

  await settled((await send("previous command")).turnId);
  const stopped = await send("interrupt commands");
  await client.event((event) => event.type === "tool.updated" && event.turnId === stopped.turnId && event.itemId === "listed");
  assert.deepEqual(await client.rpc("session.interrupt", { sessionId, turnId: stopped.turnId }), { accepted: true });
  await assert.rejects(send("inspect commands", "before cleanup"), /must be idle/);
  const terminal = await settled(stopped.turnId);
  assert.ok(terminal.type === "session.status" && terminal.outcome === "interrupted");
  const inspection = await send("inspect commands");
  const reply = await client.event((event) => event.type === "message.assistant" && event.turnId === inspection.turnId);
  assert.ok(reply.type === "message.assistant" && reply.text === "previous-process");
  await settled(inspection.turnId);

  const failure = await send("interrupt cleanup failure");
  await client.event((event) => event.type === "tool.updated" && event.turnId === failure.turnId && event.itemId === "listed");
  await client.rpc("session.interrupt", { sessionId, turnId: failure.turnId });
  const retired = await settled(failure.turnId);
  assert.ok(retired.type === "session.status" && retired.outcome === "interrupted");
  const resumed = await send("after failed cleanup");
  const answer = await client.event((event) => event.type === "message.assistant" && event.turnId === resumed.turnId);
  assert.ok(answer.type === "message.assistant" && answer.text === "resumed");
});

test("Codex refuses idle release for a child terminal or an active goal", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-idle-"));
  const runtime = await codexProvider(process.execPath, [fixture]).open({ cwd: dataDir });
  t.after(async () => {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const context = {
    signal: new AbortController().signal,
    saveSessionId() {},
    update() {},
    async request() { return { cancel: true } as const; },
  };

  await runtime.run("start background", context);
  assert.equal(await runtime.canReleaseIdle?.(), false);
  await runtime.run("finish background", context);
  assert.equal(await runtime.canReleaseIdle?.(), true);
  await runtime.run("start goal", context);
  assert.equal(await runtime.canReleaseIdle?.(), false);
  await runtime.run("finish goal", context);
  assert.equal(await runtime.canReleaseIdle?.(), true);
});

hostTest("Codex native reasoning, tool output and plan progress use one resumable activity lifecycle", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-activity-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const first = await connect(daemon.discovery);
  const { id: sessionId } = await first.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await first.rpc("session.subscribe", { sessionId });
  const { turnId } = await first.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "work", text: "activity fixture" });
  const streamed = await first.event(e => e.type === "activity.delta" && e.itemId === "command");
  assert.ok(streamed.type === "activity.delta" && !streamed.truncated && streamed.delta === "x".repeat(12000) + "last output");
  const second = await connect(daemon.discovery);
  const snapshot = await second.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.activeTurn?.id, turnId);
  assert.equal(snapshot.activeTurn?.phase, "running");
  const command = snapshot.timeline.filter(item => item.type === "tool.updated" || item.type === "activity.updated").find(activity => activity.itemId === "command");
  assert.equal(command?.category, "command");
  assert.ok(command?.output?.endsWith("last output") && command.output.length === 12011);
  const plan = snapshot.timeline.filter(item => item.type === "tool.updated" || item.type === "activity.updated").find(activity => activity.category === "plan");
  assert.deepEqual(plan?.steps, [{ text: "Inspect", status: "completed" }, { text: "Validate", status: "running" }]);
  assert.ok(snapshot.timeline.some(e => e.type === "activity.updated" && e.itemId === "thought" && e.detail === "Inspecting the layout" && e.status === "completed"));
  assert.ok(snapshot.timeline.some(e => e.type === "tool.updated" && e.itemId === "read" && e.category === "read" && e.output === "fixture output" && e.status === "completed"));
  assert.ok(!snapshot.timeline.filter(item => item.type === "tool.updated" || item.type === "activity.updated").some(activity => activity.itemId === "unrelated"));
  await second.rpc("session.send", { sessionId, clientMessageId: "finish", text: "finish", delivery: "steer", expectedTurnId: turnId });
  const done = await second.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  assert.ok(done.type === "session.status" && done.startedAt === snapshot.activeTurn?.startedAt);
  const final = await second.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(final.activeTurn, undefined);
  assert.ok(final.timeline.some(e => e.type === "tool.updated" && e.itemId === "command" && e.status === "unconfirmed" && e.output === command?.output));
});

hostTest("native configured defaults, runtime context, MCP identity and structured rate limit are exposed", async (t, { startDaemon, connect, control }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-runtime-state-"));
  let reads = 0;
  const daemon = await startDaemon({ dataDir, port: 0 }, [{
    ...codexProvider(process.execPath, [fixture, "unimux/0.173.0", "--runtime-status", "--configured"]),
    readUsage: async () => [{ id: "primary", label: "Session", shortLabel: "sess", order: 0, used: ++reads === 1 ? 93 : 100 }],
  }]);
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const details = await client.rpc<ProviderDetails>("login.details",{loginId:"codex",cwd:dataDir});
  const speed = details.models[0]?.options.find(o=>o.id==="speed");
  assert.equal(speed?.defaultValue,"priority");
  assert.notEqual(speed?.live,true);
  const { id:sessionId } = await client.rpc<SessionSummary>("session.create",{loginId:"codex",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  await local.rpc("login.usage.watch", { loginId: "codex", enabled: true });
  await client.rpc("session.send",{sessionId,clientMessageId:"limit",text:"rate limit failure"});
  const failure = await client.event(e=>e.type==="session.status" && e.outcome==="failed");
  assert.equal(failure.type === "session.status" && failure.errorCode,"rate_limit");
  assert.equal(reads, 2);
  await t.waitFor(() => assert.equal(local.quotas.get("codex")?.[0]?.used, 100));
  await client.rpc("session.telemetry.watch", { sessionId, enabled: true });
  const { handle } = await client.rpc<{handle: string}>("connections.open", { sessionId });
  const groups = await client.rpc<import("@unimux/daemon-protocol").ConnectionGroup[]>("connections.read", {handle});
  const servers = groups.find(g => g.kind === "mcp")!.rows;
  assert.equal(groups.find(g => g.kind === "app")?.rows.find(s => s.name === "Notion")?.status, "available");
  const state = client.telemetry.get(sessionId)!;
  assert.equal(state.context.value?.used, 6500);
  assert.equal(state.context.value?.max, 100000);
  const notion = servers.find(s => s.name === "Notion");
  assert.equal(notion?.status, "needs-auth");
  assert.deepEqual(notion?.actions, ["signIn"]);
  assert.equal(servers.find(s => s.name === "notes")?.status, "pending");
  assert.equal(servers.find(s => s.name === "disabled")?.actions, undefined);
  await assert.rejects(client.rpc("connections.action", { handle, connectionId: "unknown", action: "signIn" }));
  const action = await client.rpc("connections.action", { handle, connectionId: notion!.id, action: "signIn" });
  assert.deepEqual(action,{authorizationUrl:"https://example.test/sign-in"});
});

test("Codex permission catalog and application share the same native policy constraints", async () => {
  const baseline = codexPermissionBaseline({ approvalPolicy: "untrusted", approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: ["/fixture"], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } });
  const mode = new CodexPermissions(baseline);
  const requirements = { requirements: { allowedApprovalPolicies: ["on-request"], allowedSandboxModes: ["workspace-write"] } };
  assert.ok(!codexPermissionChoices(requirements, true).some(choice => choice.id === "fullAccess"));
  await assert.rejects(mode.forTurn("fullAccess", { async request() { return requirements; } }), /does not currently allow/);
  const rpc = { async request(method: string) {
    if (method === "permissionProfile/list") throw { code: -32601 };
    if (method === "experimentalFeature/list") return { data: [{ name: "guardian_approval", enabled: true }], nextCursor: null };
    return { requirements: null };
  } };
  assert.ok(codexPermissionChoices({ requirements: null }, true).some(choice => choice.id === "fullAccess"));
  await mode.forTurn("fullAccess", rpc);
  assert.deepEqual(await mode.forTurn("default", rpc), baseline);
  assert.equal((await mode.forTurn("autoReview", rpc)).sandboxPolicy, baseline.sandboxPolicy);
  assert.ok(!codexPermissionChoices(undefined, true).some(choice => choice.id === "fullAccess"));
  assert.ok(!codexPermissionChoices({ requirements: null }, true, { configuredProfile: "custom-policy" }).some(choice => choice.id === "fullAccess"));
  const custom = new CodexPermissions(codexPermissionBaseline({
    approvalPolicy: "on-request", sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: { id: "custom-policy" },
  }));
  await assert.rejects(custom.forTurn("fullAccess", rpc), /restorable/);
});

hostTest("Codex exposes explicit Full access only when native requirements allow it and restores its default on the next prompt", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-permissions-"));
  const provider = codexProvider(process.execPath, [fixture]);
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const details = await client.rpc<ProviderDetails>("login.details", { loginId: "codex", cwd: dataDir });
  assert.ok(selectChoices(details, "permissions").some(choice => choice.id === "fullAccess"));
  assert.ok(selectChoices(await codexProvider(process.execPath, [fixture, "--restricted-permissions"]).details!(), "permissions").every(choice => choice.id !== "fullAccess"));
  assert.ok(selectChoices(await codexProvider(process.execPath, [fixture, "--unknown-requirements"]).details!(), "permissions").every(choice => choice.id !== "fullAccess"));
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir, model: "fixture", options: { permissions: "fullAccess" } });
  await client.rpc("session.subscribe", { sessionId });
  async function inspect(clientMessageId: string) {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "inspect permissions", clientMessageId });
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
    const answer = client.events.findLast(e => e.type === "message.assistant" && e.turnId === turnId);
    assert.ok(answer?.type === "message.assistant");
    return JSON.parse(answer.text);
  }
  const full = await inspect("full");
  assert.deepEqual(full, { approval: "never", reviewer: "user", sandbox: { type: "dangerFullAccess" } });
  await client.rpc("session.configure", { sessionId, settings: { options: { permissions: "default" } } });
  assert.deepEqual(await inspect("default"), { approval: "on-request", reviewer: "user", sandbox: { type: "readOnly", networkAccess: false } });
  client.close();
});

test("Codex offers reset credits through App Server without creating a conversation",async()=>{
  const provider=codexProvider(process.execPath,[fixture,"--credit"]);
  const result=await provider.readUsage!();
  assert.ok(result && !Array.isArray(result));
  assert.equal(result.offers[0]?.count,3);
  assert.equal(result.offers[0]?.label, "Account reset");
  assert.equal(result.offers[0]?.description, "Refills your Codex account limits.");
  assert.equal(result.offers[0]?.expiresAt, undefined);
  assert.equal(await result.offers[0]?.redeem?.(crypto.randomUUID()),"reset");
});

test("Codex preserves the credit count and reports the earliest known available expiry", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--credit", "--expiry"]);
  const result = await provider.readUsage!();
  assert.ok(result && !Array.isArray(result));
  assert.equal(result.offers[0]?.count, 3);
  assert.equal(result.offers[0]?.earliestOnly, true);
  assert.equal(result.offers[0]?.expiresAt, "2099-01-01T00:00:00.000Z");
});

test("Codex can select the confirmed expiry even if App Server omits usage windows", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--credit", "--complete", "--no-windows"]);
  const result = await provider.readUsage!();
  assert.ok(result && !Array.isArray(result));
  assert.deepEqual(result.windows, []);
  assert.deepEqual(result.offers.map(row => row.expiresAt), [null, "2099-01-01T00:00:00.000Z", null]);
  assert.equal(result.offers[1]?.label, "Bonus reset");
  assert.equal(result.offers[1]?.description, "Restores your current Codex allowance.");
  assert.equal(await result.offers[1]?.redeem?.(crypto.randomUUID()), "reset");
});

test("managed Codex launches bind auth, usage, open and every subsequent send to one profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "codex-profiles-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await Promise.all(["home", "work"].map(async loginId => {
    let expected = loginId + "@example.test";
    const seen: string[] = [];
    const adapter = codexProvider(process.execPath, [fixture, "--profile"], {
      directory: join(root,loginId), loginId,
      verify(account) {
        if (account !== expected) throw new Error("Wrong account");
        seen.push(account);
      },
    });
    assert.equal((await adapter.auth!({action:"status"})).status, "signed_in");
    assert.ok(await adapter.readUsage!());
    const session = await adapter.open({cwd:root});
    try {
      assert.deepEqual(seen, [expected, expected, expected]);
      expected = "someone-else@example.test";
      await assert.rejects(session.run("Must never dispatch", {
        signal:new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
      }), /Wrong account/);
      await assert.rejects(adapter.open({cwd:root,nativeSessionId:"fixture-codex-thread"}), /Wrong account/);
      assert.equal((await adapter.auth!({action:"status"})).status,"failed");
      assert.equal(await adapter.readUsage!(), undefined);
    } finally { await session.close(); }
  }));
});

test("Codex uses current reviewer support and allowed profile pages, independently of the CLI version", async () => {
  const provider = codexProvider(process.execPath, [fixture, "unknown", "--profiles"]);
  const choices = selectChoices(await provider.details!(process.cwd()), "permissions");
  assert.deepEqual(choices.map(c => c.id), ["default", "askUntrusted", "autoReview", "profile::read-only", "profile:review"]);
  assert.deepEqual(choices.filter(c => !c.hiddenFromPicker).map(c => c.id),
    ["default", "askUntrusted", "autoReview"]);
  assert.equal(choices.at(-1)?.description, "Workspace review");
  const manual = codexProvider(process.execPath, [fixture, "unimux/1.0.0", "--manual"]);
  assert.ok(!selectChoices(await manual.details!(), "permissions").some(c => c.id === "autoReview"));
});

test("managed Auto-review removes conflicting shortcuts and unrestricted profiles only on protected models", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--profiles", "--managed-options"]);
  const { models } = await provider.details!();
  const choices = models.map(model => selectChoices({ models: [model] }, "permissions").map(c => c.id));
  assert.deepEqual(choices, [
    ["default", "askUntrusted", "autoReview", "fullAccess", "profile::danger-full-access", "profile::read-only", "profile:review"],
    ["default", "autoReview", "profile::read-only", "profile:review"],
  ]);
});

test("unavailable Codex policy evidence never authorizes an approval or sandbox override", async () => {
  const provider = codexProvider(process.execPath, [fixture, "--profiles", "--unknown-requirements"]);
  const details = await provider.details!();
  assert.deepEqual(selectChoices(details, "permissions").map(c => c.id), ["default"]);
  const baseline = codexPermissionBaseline({ approvalPolicy: "on-request", approvalsReviewer: "user" });
  const policy = new CodexPermissions(baseline);
  const rpc = { async request(method: string) {
    if (method === "configRequirements/read") throw new Error("Policy unavailable");
    return { data: [{ name: "guardian_approval", enabled: true }], nextCursor: null };
  } };
  for (const choice of ["askUntrusted", "autoReview", "fullAccess", "profile:review"]) {
    await assert.rejects(policy.forTurn(choice, rpc), /does not currently allow/);
  }
  assert.deepEqual(await policy.forTurn("default", rpc), baseline);
});

test("Codex does not manufacture an absent reviewer or leave an unrestorable approval override", async () => {
  const policy = new CodexPermissions(codexPermissionBaseline({ approvalPolicy: "on-request" }));
  const rpc = { async request(method: string) {
    if (method === "configRequirements/read") return { requirements: null };
    return { data: [{ name: "guardian_approval", enabled: true }], nextCursor: null };
  } };
  assert.equal((await policy.forTurn("default", rpc)).approvalsReviewer, undefined);
  await assert.rejects(policy.forTurn("autoReview", rpc), /restorable/);
  const malformed = codexPermissionBaseline({ approvalPolicy: "on-request", approvalsReviewer: { user: true } });
  assert.equal(malformed.approvalsReviewer, undefined);
  assert.ok(!codexPermissionChoices({ requirements: { featureRequirements: { guardian_approval: false } } }, true)
    .some(choice => choice.id === "autoReview"));
});

hostTest("Codex leaves a required reviewer to the provider and restores the original one on model switch", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-managed-review-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture, "--managed-options"])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir, model: "fixture" });
  await client.rpc("session.subscribe", { sessionId });
  for (const [count, model] of ["fixture", "host/protected", "fixture"].entries()) {
    await client.rpc("session.configure", { sessionId, settings: { model, options: { permissions: "default" } } });
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "inspect permissions", clientMessageId: String(count) });
    const reply = await client.event(e => e.type === "message.assistant" && e.turnId === turnId);
    assert.ok(reply.type === "message.assistant");
    assert.deepEqual(JSON.parse(reply.text), { approval: "on-request", ...(model === "fixture" && { reviewer: "user" }) });
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  }
});

test("Codex checks named profiles at dispatch and restores an inherited custom baseline exactly", async () => {
  const policy = new CodexPermissions(codexPermissionBaseline({
    approvalPolicy: "on-request", approvalsReviewer: "auto_review", activePermissionProfile: { id: "project", extends: ":workspace" },
  }));
  let allowed = true;
  const rpc = { async request(method: string) {
    if (method === "configRequirements/read") return { requirements: null };
    return { data: [{ id: "review", allowed }, { id: "project", allowed: true }], nextCursor: null };
  } };
  const selected = await policy.forTurn("profile:review", rpc);
  assert.deepEqual(JSON.parse(JSON.stringify(selected)), { permissions: "review", approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
  allowed = false;
  await assert.rejects(policy.forTurn("profile:review", rpc), /allow|unavailable/);
  await assert.rejects(policy.forTurn("profile:missing", rpc), /allow|unavailable/);
  assert.deepEqual(JSON.parse(JSON.stringify(await policy.forTurn("default", rpc))),
    { permissions: "project", approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
});

test("an incomplete profile inventory or a managed sandbox denial cannot add unrestricted access", () => {
  const blocked = { requirements: { allowedSandboxModes: ["read-only"] } };
  for (const profiles of [[], [{ id: ":danger-full-access", allowed: true, description: null }]]) {
    const choices = codexPermissionChoices(blocked, true, { profiles });
    assert.ok(!choices.some(c => c.id === "fullAccess" || c.id === "profile::danger-full-access"));
  }
});

hostTest("Codex sends the selected profile alone and restores sandbox settings on exit", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-codex-profiles-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [codexProvider(process.execPath, [fixture, "--profiles"])]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "codex", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  for (const permissions of ["profile:review", "default"]) {
    await client.rpc("session.configure", { sessionId, settings: { options: { permissions } } });
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "inspect permissions", clientMessageId: permissions });
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
    const result = client.events.find(e => e.type === "message.assistant" && e.turnId === turnId);
    assert.ok(result?.type === "message.assistant");
    assert.deepEqual(JSON.parse(result.text), { approval: "on-request", reviewer: "user", ...(permissions === "default"
      ? { sandbox: { type: "readOnly", networkAccess: false } } : { profile: "review" }) });
  }
});

test("Codex reports sanitized settings from the attached thread and ignores child overrides", async t => {
  const provider = codexProvider(process.execPath, [fixture, "--observations"]);
  const session = await provider.open({ cwd: process.cwd() });
  t.after(() => session.close());
  assert.deepEqual(session.appliedSettings?.(), { model: "opened", options: { effort: "low", speed: "normal" } });
  await session.run("inspect settings", {
    settings: { model: "selected", options: { speed: "priority" } },
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  assert.deepEqual(session.appliedSettings?.(), {
    model: "observed", options: { effort: "medium", speed: "new-tier", agentMode: "plan", permissions: "profile:project" },
  });
});
