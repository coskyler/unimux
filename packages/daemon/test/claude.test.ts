import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Options, ResolvedSettings, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Attachment, ProviderDetails, ProviderCommand, SessionSnapshot, SessionSummary } from "@unimux/daemon-protocol";
import { claudeTool } from "../src/services/agent/providers/claude/activity.js";
import { hostTest } from "./fixtures/host-test.js";
import { startDaemon } from "../src/daemon.js";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { claudeFullAccessAvailable } from "../src/services/agent/providers/claude/permissions.js";
import { ClaudeRuntimeSafety } from "../src/services/agent/providers/claude/runtime-safety.js";
import { connect } from "./client.js";

const longCommand = "echo " + "x".repeat(4400) + " full-command-tail";
const oversizedCommand = "echo " + "x".repeat(64 * 1024);

function claudeFixture(observed: Options[], inputs?: SDKUserMessage[]) {
  return ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    observed.push(options);
    const nativeId = options.resume ?? "claude-fixture";
    let interrupt = () => {};
    return {
      async supportedCommands() {
        return [
          { name: "compact", description: "Reduce context", argumentHint: "[instructions]", builtin: true },
          { name: "project-check", description: "Check the project", argumentHint: "[file]", aliases: ["pc"] },
          { name: "clear", description: "Clear native context", argumentHint: "", builtin: true },
          { name: "login", description: "Sign in natively", argumentHint: "", builtin: true },
          { name: "logout", description: "Sign out", argumentHint: "", builtin: true },
          { name: "usage", description: "Usage", argumentHint: "", builtin: true },
          { name: "usage-credits", description: "Usage credits", argumentHint: "", builtin: true },
          { name: "extra-usage", description: "Extra usage", argumentHint: "", builtin: true },
        ];
      },
      async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          inputs?.push(input);
          if (input.message.content === "discarded" || input.message.content === "refused") {
            yield { type: "command_lifecycle", command_uuid: input.uuid, state: input.message.content } as unknown as SDKMessage;
            continue;
          }
          yield { type: "system", subtype: "init", session_id: nativeId, claude_code_version: "2.1.400",
            ...(input.message.content === "observations" && { fast_mode_state: "off" }),
            ...(input.message.content === "native settings" && { model: "native", permissionMode: "acceptEdits", fast_mode_state: "on" }),
          } as SDKMessage;
          if (input.message.content === "native plan") {
            yield { type: "system", subtype: "status", permissionMode: "plan" } as SDKMessage;
          }
          const text = input.message.content;
          if (text === "exit") return;
          if (text === "limit") {
            yield started(input);
            yield { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", status: "rejected" },
              session_id: nativeId, uuid: input.uuid } as SDKMessage;
            yield { type: "assistant", parent_tool_use_id: null, error: "rate_limit",
              message: { id: "limit", content: [{ type: "text", text: "Limit reached" }] } } as SDKMessage;
            yield { type: "result", subtype: "success", is_error: true, session_id: nativeId,
              uuid: "result", result: "Limit reached" } as unknown as SDKMessage;
            continue;
          }
          yield { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", status: "allowed", utilization: 0.32 },
            session_id: nativeId, uuid: input.uuid } as SDKMessage;
          yield started(input);
          let reply = typeof text === "string" ? text : "";
          if (text === "hold") {
            const wait = Promise.withResolvers<void>();
            interrupt = wait.resolve;
            yield stream({ type: "message_start", message: { id: "message" } });
            yield stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Running" } });
            await wait.promise;
          } else if (text === "activity fixture") {
            yield stream({ type: "message_start", message: { id: "activity" } });
            yield stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
            yield stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking the code" } });
            yield stream({ type: "content_block_stop", index: 0 });
            yield stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "Looking" } });
            yield stream({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "read", name: "Read", input: {} } });
            yield { type: "assistant", parent_tool_use_id: null, message: { id: "activity", stop_reason: "tool_use", content: [
              { type: "thinking", thinking: "Checking the code" }, { type: "text", text: "Looking" },
              { type: "tool_use", id: "read", name: "Read", input: { file_path: "app.ts" } },
            ] } } as unknown as SDKMessage;
            yield { type: "user", parent_tool_use_id: "child", message: { content: [
              { type: "tool_result", tool_use_id: "read", content: "nested" },
            ] } } as unknown as SDKMessage;
            yield { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "read", content: [
              { type: "text", text: "file contents" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=" } },
            ] }] } } as unknown as SDKMessage;
            yield { type: "system", subtype: "status", status: "compacting", uuid: "compact" } as unknown as SDKMessage;
            yield { type: "system", subtype: "compact_boundary", uuid: "boundary", compact_metadata: { trigger: "auto", pre_tokens: 100 } } as unknown as SDKMessage;
            reply = "Done";
          } else if (text === "ask" || text === "ask many" || text === "tool" || text === "approve long" || text === "oversized") {
            assert.ok(options.canUseTool);
            assert.ok(options.abortController);
            const params = { signal: options.abortController.signal, toolUseID: "tool", requestId: "fixture" };
            if (text === "ask" || text === "ask many") {
              const questions = text === "ask many" ? Array.from({ length: 40 }, (_, i) => ({
                question: `Question ${i + 1}?`, options: [{ label: "Blue" }],
              })) : [{ question: "Which color?", options: [{ label: "Blue" }] }];
              const response = await options.canUseTool("AskUserQuestion", { questions }, params);
              assert.ok(response?.behavior === "allow");
              const answers = response.updatedInput?.answers as Record<string, string>;
              reply = text === "ask many" ? JSON.stringify(answers) : answers["Which color?"] ?? "";
            } else {
              const command = text === "approve long" ? longCommand :
                text === "oversized" ? oversizedCommand : "echo fixture";
              const response = await options.canUseTool("Bash", { command }, params);
              if (text === "approve long") {
                assert.ok(response?.behavior === "allow");
                assert.deepEqual(response.updatedInput, { command });
              } else {
                assert.ok(response?.behavior === "deny");
              }
              reply = response.behavior;
            }
          } else {
            yield stream({ type: "message_start", message: { id: "message" } });
            yield stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.slice(0, 2) } });
            yield { type: "assistant", parent_tool_use_id: null,
              ...(text === "/usage" && { usage_report: { rate_limits: { limits: [
                { kind: "session", group: "session", percent: 48 },
                { kind: "weekly_all", group: "weekly", percent: 33 },
                { kind: "weekly_scoped", group: "weekly", percent: 16, scope: { model: { display_name: "Test model" } } },
              ] } } }),
              message: { id: "message", content: [{ type: "text", text: reply, ...(text === "sources" && { citations: [
                { type: "web_search_result_location", url: "https://example.com/a", title: "Source A" },
                { type: "search_result_location", source: "https://example.com/b", title: "Source B" },
                { type: "web_search_result_location", url: "https://example.com/a", title: "Duplicate" },
                { type: "search_result_location", source: "/local/path", title: "Not a web URL" },
                { type: "web_search_result_location", url: "javascript:alert(1)", title: "Invalid scheme" },
              ] }) }] } } as SDKMessage;
          }
          if (text === "auth error") {
            const diagnostic = "Not logged in · Please run /login";
            yield { type: "assistant", parent_tool_use_id: null, error: "authentication_failed",
              message: { id: "synthetic", content: [{ type: "text", text: diagnostic }] } } as SDKMessage;
            yield { type: "result", subtype: "success", is_error: true, session_id: nativeId,
              uuid: "result", result: diagnostic } as unknown as SDKMessage;
            continue;
          }
          yield { type: "result", subtype: "success", is_error: false, session_id: nativeId,
            uuid: "result", result: reply } as unknown as SDKMessage;
        }
      },
      async interrupt() {
        interrupt();
        return undefined;
      },
      close() { interrupt(); },
    };
  };
}

function started(input: SDKUserMessage): SDKMessage {
  assert.ok(input.uuid);
  return { type: "command_lifecycle", command_uuid: input.uuid, state: "started" } as unknown as SDKMessage;
}

function stream(event: unknown): SDKMessage {
  return { type: "stream_event", parent_tool_use_id: null, session_id: "claude-fixture", event } as SDKMessage;
}

hostTest("Claude preserves each native text block, its citations and its position among activities", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-blocks-"));
  const id = "msg_multiple";
  const assistant = (content: unknown[], stop_reason: string | null = null) => ({
    type: "assistant", parent_tool_use_id: null, message: { id, content, stop_reason },
  }) as SDKMessage;
  const first = { type: "text", text: "First answer.", citations: [
    { type: "web_search_result_location", url: "https://example.com/first", title: "First" },
  ] };
  const thought = { type: "thinking", thinking: "Checking." };
  const last = { type: "text", text: "Last answer." };
  const daemon = await startDaemon({ dataDir, port: 0 }, [claudeProvider({ executable: process.execPath,
    loadQuery: async () => ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          yield started(input);
          if (input.message.content === "early exit") {
            yield assistant([first]);
            yield stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Partial" } });
            return;
          }
          if (input.message.content !== "aggregate") {
            yield stream({ type: "message_start", message: { id } });
            for (const [index, block] of [first, thought, last].entries()) {
              const delta = "text" in block ? { type: "text_delta", text: block.text.slice(0, 3) }
                : { type: "thinking_delta", thinking: thought.thinking.slice(0, 3) };
              const start = "text" in block ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
              yield stream({ type: "content_block_start", index, content_block: start });
              yield stream({ type: "content_block_delta", index, delta });
              if (input.message.content === "streamed") yield assistant([block]);
              yield stream({ type: "content_block_stop", index });
            }
            yield stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
            yield stream({ type: "message_stop" });
          }
          if (input.message.content !== "streamed") yield assistant([first, thought, last], "end_turn");
          yield { type: "result", subtype: "success", session_id: "claude-fixture", result: last.text } as SDKMessage;
        }
      },
      async interrupt() {}, close() {},
    }),
  })]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  for (const text of ["streamed", "aggregate", "aggregate after stream"]) {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
    const { timeline } = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
    const contents = timeline.filter(item => "turnId" in item && item.turnId === turnId).map(item =>
      item.type === "message.assistant" ? [item.text, item.phase, item.citations?.map(c => c.title)] :
      item.type === "activity.updated" ? [item.detail, item.status] : undefined).filter(Boolean);
    assert.deepEqual(contents, [[first.text, "final", ["First"]], [thought.thinking, "completed"], [last.text, "final", undefined]]);
  }
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "early exit", text: "early exit" });
  await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "failed");
  const { timeline } = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(timeline.flatMap(item => item.type === "message.assistant" && item.turnId === turnId
    ? [[item.text, item.interrupted, item.citations?.map(c => c.title)]] : []),
    [[first.text, undefined, ["First"]], ["Partial", true, undefined]]);
});

hostTest("Claude validates per-model controls and restores the selected permissions after Plan", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-controls-"));
  const flags: unknown[] = [];
  const modes: string[] = [];
  const fixture = claudeFixture([]);
  const provider = claudeProvider({ executable: process.execPath, resolveSettings: async () => ({ effective: {}, sources: [], provenance: {} }), loadQuery: async () => input => ({
    ...fixture(input),
    async supportedModels() { return [
      { value: "large", displayName: "Large", description: "", supportsFastMode: true, supportsAutoMode: true },
      { value: "small", displayName: "Small", description: "" },
    ]; },
    async applyFlagSettings(value) { flags.push(value); },
    async setPermissionMode(mode) { modes.push(mode); },
  }) });
  const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const details = await client.rpc<ProviderDetails>("login.details", { loginId: "claude", cwd: dataDir });
  assert.deepEqual(details.models[0]?.options.map(o => o.command), ["permissions", "speed", "plan"]);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir,
    model: "large", options: { permissions: "auto", speed: "fast", agentMode: "plan" } });
  await client.rpc("session.subscribe", { sessionId });
  const configure = (settings: object) => client.rpc("session.configure", { sessionId, settings });
  await assert.rejects(configure({ model: "small" }), /Unsupported (speed|permissions)/);
  await assert.rejects(configure({ model: "small", options: { speed: "normal", permissions: "auto" } }), /Unsupported permissions/);
  async function turn(clientMessageId: string) {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "hello", clientMessageId });
    await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  }
  await turn("plan");
  await configure({ options: { agentMode: "agent" } });
  await turn("agent");
  await configure({ model: "small", options: { speed: "normal", permissions: "dontAsk", agentMode: "agent" } });
  await turn("small");
  assert.deepEqual(modes, ["plan", "auto", "dontAsk"]);
  assert.deepEqual(flags, [{ model: "large", fastMode: true }, { model: "small", fastMode: false }]);
});

hostTest("Claude keeps autonomous results separate, and background permissions wait for user response", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-correlation-"));
  const backgroundStarted = Promise.withResolvers<void>();
  const finishBackground = Promise.withResolvers<void>();
  let nativeInterrupts = 0;
  const nativeId = "claude-correlation";
  const init = { type: "system", subtype: "init", session_id: nativeId } as SDKMessage;
  const result = (text: string, input?: SDKUserMessage) => ({
    type: "result", subtype: "success", is_error: false, session_id: nativeId,
    uuid: text, result: text, user_message_uuid: input?.uuid,
  }) as unknown as SDKMessage;
  const daemon = await startDaemon({ dataDir, port: 0 }, [claudeProvider({
    executable: process.execPath,
    loadQuery: async () => ({ prompt, options }) => ({
      async *[Symbol.asyncIterator]() {
        const input = prompt[Symbol.asyncIterator]();
        const first = (await input.next()).value;
        assert.equal(first.message.content, "first");
        yield started(first);
        yield init;
        yield result("first answer", first);
        yield init;
        backgroundStarted.resolve();
        await finishBackground.promise;
        if (options.abortController?.signal.aborted) return;
        yield result("background answer");

        const next = (await input.next()).value;
        assert.equal(next.message.content, "next");
        // Cover a second wake-up which raced the submission before its command was started.
        yield init;
        const permission = await options.canUseTool?.("Bash", { command: "echo background" }, {
          signal: new AbortController().signal, toolUseID: "bg-tool", requestId: "bg-request",
        });
        assert.equal(permission?.behavior, "deny");
        yield result("racing background answer");
        yield started(next);
        yield init;
        yield result("stale tagged answer", first);
        yield result("actual next answer");
        for (let remaining = await input.next(); !remaining.done; remaining = await input.next()) {
          yield started(remaining.value);
          yield result("continued", remaining.value);
        }
      },
      async interrupt() { nativeInterrupts++; return undefined; },
      close() { finishBackground.resolve(); },
    }),
  })]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { cwd: dataDir, loginId: "claude" });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && !!event.outcome);

  await settled((await send("first")).turnId);
  await backgroundStarted.promise;
  const awake = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(awake.session.status, "running");
  const next = (await client.rpc<{turnId: string}>("session.send", { sessionId, clientMessageId: "next", text: "next", delivery: "queue" })).turnId;
  finishBackground.resolve();
  const backgroundRequest = await client.event(event => event.type === "request.opened" && event.request.turnId === null);
  assert.ok(backgroundRequest.type === "request.opened");
  client.close();
  const revisited = await connect(daemon.discovery);
  const pending = await revisited.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(pending.pendingRequests[0]?.id, backgroundRequest.request.id);
  await revisited.rpc("session.respond", { sessionId, requestId: backgroundRequest.request.id, response: { choice: "deny" } });
  await revisited.event(event => event.type === "session.status" && event.turnId === next && !!event.outcome);
  const { timeline } = await revisited.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(timeline.flatMap((event) =>
    event.type === "message.assistant" && event.turnId === next ? [event.text] : []), ["actual next answer"]);
  assert.equal(pending.pendingRequests[0]?.turnId, null);
  const replies = timeline.filter(item => item.type === "message.assistant");
  assert.ok(replies.some(item => item.text === "background answer" && item.turnId === awake.session.turnId));
  assert.ok(replies.some(item => item.text === "racing background answer" && item.turnId !== next));
  assert.equal(nativeInterrupts, 0);
});

test("a structured Claude usage reply updates the account without parsing assistant text", async t => {
  const updates: unknown[] = [];
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => claudeFixture([]) });
  const runtime = await provider.open({ cwd: process.cwd(), onUsage(update) {
    if (update.type === "update") updates.push(update.windows.map(w => [w.id, w.bucket?.name, w.used]));
  } });
  t.after(() => runtime.close());
  const result = await runtime.runCommand!("native:usage", "", {
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(updates.at(-1), [
    ["five_hour", undefined, 48], ["seven_day", undefined, 33], ["seven_day", "Test model", 16],
  ]);
});

test("Claude rejection and diagnostic refresh stale usage once without a manual read", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-limit-"));
  let reads = 0;
  const daemon = await startDaemon({ dataDir, port: 0 }, [{
    ...claudeProvider({ executable: process.execPath, loadQuery: async () => claudeFixture([]) }),
    readUsage: async () => [{ id: "five_hour", label: "Session", shortLabel: "sess", order: 0, used: ++reads === 1 ? 94 : 100 }],
  }]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  await client.rpc("login.usage.watch", { loginId: "claude", enabled: true });
  await client.rpc("session.send", { sessionId, clientMessageId: "limit", text: "limit" });
  await client.event(e => e.type === "session.status" && e.outcome === "failed");
  assert.equal(reads, 2);
  assert.equal(client.quotas.get("claude")?.[0]?.used, 100);
});

hostTest("Claude streams through the WebSocket, answers SDK callbacks and resumes after exit", async (t, { startDaemon, connect, control }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-"));
  const options: Options[] = [];
  const daemon = await startDaemon({ dataDir, port: 0 }, [{ ...claudeProvider({
    executable: process.execPath, loadQuery: async () => claudeFixture(options),
  }), readUsage: async () => [] }]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const { id: sessionId, cwd } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = (text: string) => client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: text, text });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && event.outcome !== undefined);

  await local.rpc("login.usage.watch", { loginId: "claude", enabled: true });
  for (const state of ["discarded", "refused"]) {
    const { turnId } = await send(state);
    const event = await settled(turnId);
    assert.ok(event.type === "session.status" && event.outcome === "failed");
    assert.equal(event.error, `Claude ${state} the prompt.`);
  }
  const first = await send("Hello");
  await settled(first.turnId);
  await t.waitFor(() => assert.deepEqual(local.quotas.get("claude"), [{ id: "five_hour", label: "Session", shortLabel: "sess", order: 0, used: 32 }]));
  const response = client.events.find((event) => event.type === "message.assistant" && event.turnId === first.turnId);
  assert.equal(response?.type === "message.assistant" && response.text, "Hello");
  assert.equal(options[0]?.pathToClaudeCodeExecutable, process.execPath);
  assert.equal(options[0]?.cwd, cwd);
  assert.equal(options[0]?.env?.UNIMUX_SESSION_ID, sessionId);
  const instructions = (await readFile(new URL(import.meta.resolve("#agent-instructions")), "utf8")).trim();
  const suffix = (await readFile(new URL(import.meta.resolve("#provider-instructions/claude")), "utf8")).trim();
  const expectedPrompt = { type: "preset", preset: "claude_code", append: [instructions, suffix].join("\n\n") };
  assert.deepEqual(options[0]?.systemPrompt, expectedPrompt);

  const ask = await send("ask");
  const question = await client.event((event) => event.type === "request.opened" && event.request.turnId === ask.turnId);
  assert.equal(question.type, "request.opened");
  await client.rpc("session.respond", { sessionId, requestId: question.request.id, response: { answers: { "0": ["Blue"] } } });
  await settled(ask.turnId);
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "Blue"));

  const many = await send("ask many");
  const largeQuestion = await client.event(e => e.type === "request.opened" && e.request.turnId === many.turnId);
  assert.ok(largeQuestion.type === "request.opened" && largeQuestion.request.kind === "question");
  assert.equal(largeQuestion.request.questions.length, 40);
  const largeAnswers = Object.fromEntries(largeQuestion.request.questions.map(q => [q.id, ["Blue"]]));
  await client.rpc("session.respond", { sessionId, requestId: largeQuestion.request.id, response: { answers: largeAnswers } });
  await settled(many.turnId);
  const expected = Object.fromEntries(largeQuestion.request.questions.map(q => [q.prompt, "Blue"]));
  assert.ok(client.events.some(e => e.type === "message.assistant" && e.turnId === many.turnId && e.text === JSON.stringify(expected)));

  const tool = await send("tool");
  const approval = await client.event((event) => event.type === "request.opened" && event.request.turnId === tool.turnId);
  assert.equal(approval.type, "request.opened");
  await client.rpc("session.respond", { sessionId, requestId: approval.request.id, response: { choice: "deny" } });
  await settled(tool.turnId);
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "deny"));

  const long = await send("approve long");
  const longApproval = await client.event((event) => event.type === "request.opened" && event.request.turnId === long.turnId);
  assert.ok(longApproval.type === "request.opened" && longApproval.request.kind === "approval");
  assert.deepEqual(longApproval.request.detail, { kind: "command", command: longCommand });
  await client.rpc("session.respond", { sessionId, requestId: longApproval.request.id, response: { choice: "allow" } });
  const approved = await settled(long.turnId);
  assert.ok(approved.type === "session.status" && approved.outcome === "completed");

  const oversized = await send("oversized");
  const largeApproval = await client.event(event => event.type === "request.opened" && event.request.turnId === oversized.turnId);
  assert.ok(largeApproval.type === "request.opened" && largeApproval.request.kind === "approval");
  assert.deepEqual(largeApproval.request.detail, { kind: "command", command: oversizedCommand });
  await client.rpc("session.respond", {sessionId, requestId:largeApproval.request.id,response:{choice:"deny"}});
  const denied = await settled(oversized.turnId);
  assert.ok(denied.type === "session.status" && denied.outcome === "completed");
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.turnId === oversized.turnId &&
    event.text === "deny"));

  const hold = await send("hold");
  await client.event((event) => event.type === "message.delta" && event.turnId === hold.turnId);
  await client.rpc("session.interrupt", { sessionId, turnId: hold.turnId });
  const interrupted = await settled(hold.turnId);
  assert.equal(interrupted.type === "session.status" && interrupted.outcome, "interrupted");

  const exit = await send("exit");
  const failure = await settled(exit.turnId);
  assert.equal(failure.type === "session.status" && failure.outcome, "failed");
  const again = await send("Again");
  await settled(again.turnId);
  assert.equal(options[1]?.resume, "claude-fixture");
  assert.equal(options[1]?.env?.UNIMUX_SESSION_ID, sessionId);
  assert.deepEqual(options[1]?.systemPrompt, expectedPrompt);
});

hostTest("Claude native web citations survive completion and history without classifying Markdown links", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-citations-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [{ ...claudeProvider({
    executable: process.execPath, loadQuery: async () => claudeFixture([]),
  }), readUsage: async () => [] }]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const send = async (id: string, text: string) => {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: id, text });
    await client.event(event => event.type === "session.status" && event.turnId === turnId && event.outcome === "completed");
    return client.event(event => event.type === "message.assistant" && event.turnId === turnId);
  };
  const ordinary = await send("link", "[Example](https://example.com/a)");
  assert.ok(ordinary.type === "message.assistant");
  assert.equal(ordinary.citations, undefined);
  const cited = await send("sources", "sources");
  assert.ok(cited.type === "message.assistant");
  assert.equal(cited.text, "sources");
  assert.deepEqual(cited.citations, [
    { url: "https://example.com/a", title: "Source A" },
    { url: "https://example.com/b", title: "Source B" },
  ]);
  const restored = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(restored.timeline.find(event => event.type === "message.assistant" && event.turnId === cited.turnId),
    { ...cited, id: `assistant:${cited.turnId}:${cited.itemId}`, revision:cited.sequence, sequence: cited.startSequence, at: cited.startedAt });
  const history = await client.rpc<Pick<SessionSnapshot, "timeline">>("session.history", { sessionId });
  assert.deepEqual(history.timeline.find(event => event.type === "message.assistant" && event.turnId === cited.turnId),
    { ...cited, id: `assistant:${cited.turnId}:${cited.itemId}`, revision:cited.sequence, sequence: cited.startSequence, at: cited.startedAt });
});

hostTest("Claude command discovery starts no conversation and sign-in failures preserve genuine output", async (t, { startDaemon, connect, control, remote }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-commands-"));
  const options: Options[] = [];
  const daemon = await startDaemon({ dataDir, port: 0 }, [claudeProvider({
    executable: process.execPath, loadQuery: async () => claudeFixture(options),
  })]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const local = await control(daemon.discovery);
  const accountCommands = ["native:logout", "native:usage", "native:usage-credits", "native:extra-usage"];
  assert.deepEqual((await client.rpc<ProviderCommand[]>("login.commands", { loginId: "claude", cwd: dataDir }))
    .map(({ id, requiresSession }) => [id, requiresSession]), [["native:compact", true], ["skill:project-check", undefined],
      ...(remote ? [] : accountCommands.map(id => [id, undefined]))]);
  const [status] = await local.rpc<import("@unimux/daemon-protocol").ProviderStatus[]>("providers.list");
  assert.deepEqual(status?.commandActions?.map(({ name, action }) => [name, action]), [["clear", "freshChat"], ["login", "login"], ["model", "model"], ["connections", "connections"]]);
  assert.equal(options[0]?.pathToClaudeCodeExecutable, process.execPath);
  assert.equal(options[0]?.persistSession, false);
  assert.deepEqual(await client.rpc("sessions.list"), []);

  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const settled = (turnId: string) => client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && !!event.outcome);
  await assert.rejects(client.rpc("session.command", { sessionId, clientMessageId: "clear", commandId: "native:clear", text: "/clear" }), /handled by the app/);
  await assert.rejects(client.rpc("session.command", { sessionId, clientMessageId: "login", commandId: "native:login", text: "/login" }), /handled by the app/);
  const request = { sessionId, clientMessageId: "command", commandId: "skill:project-check", text: "/pc file.txt" };
  const { turnId: command } = await client.rpc<{ turnId: string }>("session.command", request);
  assert.deepEqual(await client.rpc("session.command", request), { turnId: command });
  await assert.rejects(client.rpc("session.send", { sessionId, clientMessageId: "command", text: request.text }),
    /already belongs/);
  for (const commandId of accountCommands) await assert.rejects(client.rpc("session.command", { ...request, commandId }),
    remote ? /on the host/ : /already belongs/);
  await settled(command);
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.text === "/project-check file.txt"));
  assert.ok(client.events.some((event) => event.type === "message.user" && event.text === request.text));

  const { turnId: failure } = await client.rpc<{ turnId: string }>("session.send", {
    sessionId, clientMessageId: "auth-error", text: "auth error",
  });
  const failed = await settled(failure);
  assert.ok(failed.type === "session.status" && failed.outcome === "failed");
  assert.equal(failed.errorCode, "authentication_required");
  assert.equal(failed.error, "Not logged in · Please run /login");
  const { timeline } = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.deepEqual(timeline.flatMap((event) =>
    event.type === "message.assistant" && event.turnId === failure ? [event.text] : []), ["auth error"]);

  const { turnId: retried } = await client.rpc<{ turnId: string }>("session.send", {
    sessionId, clientMessageId: "new-turn", text: "/plain", literal: remote ? undefined : true,
  });
  await settled(retried);
  assert.equal(options.at(-1)?.resume, "claude-fixture");
  assert.ok(client.events.some((event) => event.type === "message.user" && event.turnId === retried && event.text === "/plain"));
  assert.ok(client.events.some((event) => event.type === "message.assistant" && event.turnId === retried && event.text === "\\/plain"));
});

for (const continuation of [true, false]) hostTest(`Claude releases an awaited task once with continuation=${continuation}`, async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-notice-"));
  const report = Promise.withResolvers<void>();
  const system = (subtype: string, fields: Record<string, unknown> = {}) =>
    ({type:"system", subtype, session_id:"native", ...fields}) as SDKMessage;
  const daemon = await startDaemon({dataDir,port:0}, [claudeProvider({executable:process.execPath,
    loadQuery: async () => ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        for await (const input of prompt) {
          yield started(input);
          yield system("task_started", { task_type:"local_agent", task_id:"review", is_backgrounded:true });
          yield { type:"result", subtype:"success", session_id:"native", result:"Waiting" } as SDKMessage;
          await report.promise;
          yield system("task_notification", {task_id:"review", status:"completed"});
          if (continuation) yield system("init");
          yield system("session_state_changed", {state:"idle"});
        }
      },
      async interrupt(){}, close(){},
    }),
  })]);
  t.after(async () => { report.resolve(); await daemon.close(); await rm(dataDir, {recursive:true,force:true}); });
  const client = await connect(daemon.discovery);
  const {id:sessionId} = await client.rpc<SessionSummary>("session.create", {loginId:"claude",cwd:dataDir});
  const snapshot = () => client.rpc<SessionSnapshot>("session.subscribe", {sessionId});
  await snapshot();
  const {turnId} = await client.rpc<{turnId:string}>("session.send",{sessionId,clientMessageId:"prompt",text:"Review"});
  const settled = await client.event(e => e.type === "session.status" && !!e.outcome);
  assert.equal(settled.workState,"working");
  report.resolve();
  await client.event(e => e.type === "conversation.item" && e.item.type === "session.status" ||
    e.type === "session.status" && e.turnId !== turnId && !!e.outcome);
  const final = await snapshot();
  assert.equal(final.workState,"idle");
  assert.ok(final.latestFinishedTurn);
  assert.equal(final.latestFinishedTurn.turnId !== turnId, continuation);
  assert.equal(final.timeline.filter(e => e.type === "session.status" && !e.completionDeferred).length, 1);
  assert.ok(!client.events.some(e => e.sequence < final.latestFinishedTurn!.sequence && e.workState === "idle" && continuation));
});

test("Claude replacement rosters do not rearm a delivered notification or await an ambient task", () => {
  const runtime = new ClaudeRuntimeSafety();
  const run = { task_id: "build", run_id: "1" };
  const system = (subtype: string, data: Record<string, unknown> = {}) =>
    runtime.observe({ type: "system", subtype, ...data } as SDKMessage);
  const roster = (...tasks: object[]) => system("background_tasks_changed", { tasks });
  roster(run);
  system("task_notification", run);
  roster(run);
  system("session_state_changed", { state: "idle" });
  assert.equal(runtime.canRelease(), false);
  roster();
  assert.equal(runtime.canRelease(), true);
  const resumed = { ...run, run_id: "2" };
  roster(resumed);
  roster({ ...resumed, ambient: true });
  assert.equal(runtime.canRelease(), false);
  roster();
  assert.equal(runtime.canRelease(), true);
});

test("Claude keeps runtimes with active background tasks, pending delivery, or schedules", () => {
  const runtime = new ClaudeRuntimeSafety();
  const system = (subtype: string, data: Record<string, unknown> = {}) =>
    runtime.observe({ type: "system", subtype, ...data } as SDKMessage);

  system("init", { claude_code_version: "2.1.291" });
  system("session_state_changed", { state: "idle" });
  assert.equal(runtime.canRelease(), false, "old versions require roster evidence");

  system("background_tasks_changed", { tasks: [{ task_id: "build", run_id: "current" }] });
  assert.equal(runtime.canRelease(), false);
  system("background_tasks_changed", { tasks: [] });
  system("task_notification", { task_id: "build", run_id: "old" });
  assert.equal(runtime.canRelease(), false, "an older notification must not settle the current task");
  system("task_notification", { task_id: "build", run_id: "current" });
  assert.equal(runtime.canRelease(), false, "a completion notification can start a continuation");
  system("session_state_changed", { state: "idle" });
  assert.equal(runtime.canRelease(), true);

  runtime.submitted("/loop check the build");
  system("session_state_changed", { state: "idle" });
  assert.equal(runtime.canRelease(), false, "an unresolved schedule can wake the session");
  runtime.observeSchedules([{ id: "scheduled-build" }]);
  assert.equal(runtime.canRelease(), false);
  runtime.observeSchedules([]);
  assert.equal(runtime.canRelease(), true);
});

test("Claude classifies fetching a known URL separately from a web search", () => {
  const url = "https://example.test/project";
  const fetch = claudeTool("read", "WebFetch", { url });
  assert.equal(fetch.category, "read");
  assert.equal(fetch.target, url);
  assert.equal(claudeTool("search", "WebSearch", { query: "project" }).category, "webSearch");
});

hostTest("Claude streams reasoning and native tool lifecycle independently of assistant prose", async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-activity-"));
  const daemon = await startDaemon({ dataDir, port: 0 }, [{ ...claudeProvider({
    executable: process.execPath, loadQuery: async () => claudeFixture([]),
  }), readUsage: async () => [] }]);
  t.after(async () => { await daemon.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId: "activity", text: "activity fixture" });
  await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome === "completed");
  const snapshot = await client.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  const thought = snapshot.timeline.filter(e => e.type === "activity.updated" && e.category === "reasoning");
  assert.equal(thought.length, 1); // One canonical item for the entire lifecycle.
  assert.ok(thought.some(e => e.type === "activity.updated" && e.status === "completed" && e.detail === "Checking the code"));
  assert.ok(snapshot.timeline.some(e => e.type === "tool.updated" && e.status === "completed" && e.category === "read" && e.paths?.[0] === "app.ts" && e.output === "file contents"));
  assert.ok(snapshot.timeline.some(e => e.type === "activity.updated" && e.category === "compaction" && e.status === "completed"));
  const tools = snapshot.timeline.filter(e => e.type === "tool.updated");
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.attachments?.[0]?.mimeType, "image/png");
  assert.deepEqual(snapshot.timeline.flatMap(e => e.type === "message.assistant" ? [[e.text, e.phase]] : []),
    [["Looking", "commentary"], ["Done", "final"]]);
});

test("Claude permission catalog respects native settings and machine-policy availability", () => {
  const normal: ResolvedSettings = { effective: {}, sources: [], provenance: {} };
  assert.equal(claudeFullAccessAvailable(normal, false), true);
  assert.equal(claudeFullAccessAvailable(normal, true), false);
  assert.equal(claudeFullAccessAvailable(undefined, false), false);
  assert.equal(claudeFullAccessAvailable({ ...normal, machinePolicy: { didNotLoad: ["file"] } }, false), false);
  assert.equal(claudeFullAccessAvailable({ ...normal, effective: { permissions: { disableBypassPermissionsMode: "disable" } } }, false), false);
  assert.equal(claudeFullAccessAvailable({ ...normal, sources: [{ source: "managed", settings: { permissions: { disableBypassPermissionsMode: "disable" } } }] }, false), false);
});

hostTest("Claude explicitly switches native permission modes within one query, including Plan restoration and a refused transition", { skip: process.getuid?.() === 0 }, async (t, { startDaemon, connect }) => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-claude-full-access-"));
  const launches: Options[] = [];
  const modes: string[] = [];
  let settings: ResolvedSettings = { effective: {}, sources: [], provenance: {} };
  let refuse = false;
  let fastMode = false;
  const fixture = claudeFixture(launches);
  const provider = claudeProvider({ executable: process.execPath, resolveSettings: async () => settings,
    loadQuery: async () => input => ({
      ...fixture(input),
      async supportedModels() { return [{ value: "fixture", displayName: "Fixture", description: "", supportsFastMode: true }]; },
      async applyFlagSettings(flags) { fastMode = flags.fastMode ?? fastMode; },
      async setPermissionMode(mode) {
        modes.push(mode);
        return { mode: refuse ? "default" : mode };
      },
    }),
  });
  const daemon = await startDaemon({ dataDir: dir, port: 0 }, [provider]);
  t.after(async () => { await daemon.close(); await rm(dir, { recursive: true, force: true }); });
  const client = await connect(daemon.discovery);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dir, model: "fixture",
    options: { permissions: "default", agentMode: "agent" } });
  await client.rpc("session.subscribe", { sessionId });
  async function turn(clientMessageId: string, outcome = "completed") {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, text: "fixture response", clientMessageId });
    const event = await client.event(e => e.type === "session.status" && e.turnId === turnId && !!e.outcome);
    assert.ok(event.type === "session.status");
    assert.equal(event.outcome, outcome);
    return turnId;
  }
  const configure = (options: Record<string, string>) => client.rpc("session.configure", { sessionId, settings: { options } });
  await turn("default");
  await configure({ permissions: "bypassPermissions" });
  await turn("full");
  await configure({ agentMode: "plan" });
  await turn("plan");
  await configure({ agentMode: "agent" });
  await turn("full-again");
  await configure({ permissions: "default" });
  await turn("safe");
  assert.deepEqual(modes, ["default", "bypassPermissions", "plan", "bypassPermissions", "default"]);
  const live = launches.filter(options => options.persistSession !== false);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.allowDangerouslySkipPermissions, true);
  assert.notEqual(live[0]!.permissionMode, "bypassPermissions");
  await configure({ permissions: "bypassPermissions" });
  await configure({ speed: "fast" });
  refuse = true;
  const refused = await turn("refused", "failed");
  assert.ok(!client.events.some(e => e.type === "message.assistant" && e.turnId === refused));
  assert.equal(fastMode, false);
  settings = { ...settings, effective: { permissions: { disableBypassPermissionsMode: "disable" } } };
  const restricted = await turn("restricted", "failed");
  assert.ok(!client.events.some(e => e.type === "message.assistant" && e.turnId === restricted));
  client.close();
});

hostTest("Claude keeps supported image/PDF blocks native and adds other files as provider-only context",async (t, { startDaemon, connect, stage }) => {
  const dataDir=await mkdtemp(join(tmpdir(),"unimux-claude-files-"));
  const inputs:SDKUserMessage[]=[];
  const daemon=await startDaemon({dataDir,port:0},[{...claudeProvider({executable:process.execPath,loadQuery:async()=>claudeFixture([],inputs)}),readUsage:async()=>[]}]);
  t.after(async()=>{await daemon.close();await rm(dataDir,{recursive:true,force:true});});
  const client=await connect(daemon.discovery);
  const {id:sessionId}=await client.rpc<SessionSummary>("session.create",{loginId:"claude",cwd:dataDir});
  await client.rpc("session.subscribe",{sessionId});
  const image=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=","base64");
  const pdf=Buffer.from("%PDF-1.7 fixture");
  const files:Attachment[]=[];
  for(const [name,bytes] of [["diagram.png",image],["manual.pdf",pdf],["notes.txt",Buffer.from("fixture notes")]] as const) {
    const path=join(dataDir,name);await writeFile(path,bytes);
    files.push(await stage(client, path));
  }
  const text="Inspect these attachments";
  await client.rpc("session.send",{sessionId,clientMessageId:"mixed",text,attachments:files});
  await client.event(e=>e.type==="session.status"&&e.outcome==="completed");
  const content=inputs[0]?.message.content;
  assert.ok(Array.isArray(content));
  assert.equal(content.length,3);
  assert.deepEqual(content.slice(1),[
    {type:"image",source:{type:"base64",media_type:"image/png",data:image.toString("base64")}},
    {type:"document",source:{type:"base64",media_type:"application/pdf",data:pdf.toString("base64")},title:"manual.pdf"}
  ]);
  const block=content[0];
  assert.ok(block?.type==="text");
  const notes = files[2]!;
  const expectedPath = join(dataDir, "attachments", notes.id, "notes.txt");
  assert.equal(block.text, text + "\n\nAttached file: " + expectedPath);
  assert.equal(await readFile(expectedPath, "utf8"), "fixture notes");
  const snapshot=await client.rpc<SessionSnapshot>("session.subscribe",{sessionId});
  const user=snapshot.timeline.find(i=>i.type==="message.user");
  assert.ok(user?.type==="message.user");
  assert.equal(user.text,text);
  assert.deepEqual(user.attachments,files.map(({draftKey:_,...file})=>file));
});

test("Claude distinguishes applied settings from successful flag writes and native speed reports", async t => {
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => input => ({
    ...claudeFixture([])(input),
    async applyFlagSettings() {},
    async getSettings() { return { effective: { fastMode: true }, applied: {
      model: "resolved", effort: "medium", ultracodeRequested: true, ultracode: false, private: "hidden",
    } }; },
  }) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const result = await runtime.run("observations", {
    settings: { model: "alias", options: { effort: "high", speed: "fast", ultracode: true } },
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(runtime.appliedSettings?.(), {
    model: "resolved", options: { effort: "medium", speed: "normal", ultracode: false },
  });
});

test("Claude restores the requested permission mode after a partial or uncertain settings write", async t => {
  const modes: string[] = [];
  const inputs: SDKUserMessage[] = [];
  let loseReply = false;
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => input => ({
    ...claudeFixture([], inputs)(input),
    async setPermissionMode(mode) {
      modes.push(mode);
      if (loseReply) throw new Error("lost reply");
    },
    async applyFlagSettings(flags) {
      if (flags.model === "unavailable") throw new Error("unsupported model");
    },
  }) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const run = (permissions: string, model = "original") => runtime.run("hello", {
    settings: { model, options: { permissions } },
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  assert.equal((await run("default")).outcome, "completed");
  assert.equal((await run("acceptEdits", "unavailable")).outcome, "failed");
  assert.equal((await run("default")).outcome, "completed");
  loseReply = true;
  assert.equal((await run("acceptEdits")).outcome, "failed");
  loseReply = false;
  assert.equal((await run("default")).outcome, "completed");
  assert.equal(inputs.length, 3);
  assert.deepEqual(modes, ["default", "acceptEdits", "default", "acceptEdits", "default"]);
  assert.equal(runtime.permissionSummary?.(), undefined);
});

for (const wake of ["flag application", "a native wake", "an idle-only wake"]) {
  test(`Claude restores permissions changed during ${wake} before sending`, { timeout: 5000 }, async t => {
    const flags = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const modes: string[] = [];
    const inputs: string[] = [];
    let permission = "";
    const result = (input?: SDKUserMessage) => ({ type: "result", subtype: "success", session_id: "native",
      result: "done", uuid: input ? "reply" : "wake", user_message_uuid: input?.uuid }) as unknown as SDKMessage;
    const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => ({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        await flags.promise;
        if (wake !== "flag application") {
          yield { type: "system", subtype: "init", session_id: "native" } as SDKMessage;
          if (wake === "a native wake") yield { type: "assistant", parent_tool_use_id: null, message: { id: "background", content: [] } } as unknown as SDKMessage;
        }
        permission = "acceptEdits";
        yield { type: "system", subtype: "status", permissionMode: permission, status: null } as SDKMessage;
        changed.resolve();
        if (wake !== "flag application") {
          await finish.promise;
          yield wake === "a native wake" ? result() : { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
        }
        for await (const input of prompt) {
          inputs.push(permission);
          yield started(input);
          yield result(input);
        }
      },
      async setPermissionMode(mode) { permission = mode; modes.push(mode); return { mode }; },
      async applyFlagSettings() { flags.resolve(); await changed.promise; },
      async interrupt() {}, close() { finish.resolve(); },
    }) });
    const context = { signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); } };
    const runtime = await provider.open({ cwd: process.cwd(), nativeSessionId: "native",
      openTurn(run) { void run({ ...context, turnId: "wake" }); return true; },
    });
    t.after(() => runtime.close());
    const response = runtime.run("prompt", { ...context, turnId: "user", settings: { model: "model", options: { permissions: "default" } } });
    await changed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    finish.resolve();
    assert.equal((await response).outcome, "completed");
    assert.deepEqual(inputs, ["default"]);
    assert.deepEqual(modes, ["default", "default"]);
  });
}

test("Claude late model observations cannot overwrite newer settings or manufacture permission confirmation", async t => {
  const first = Promise.withResolvers<unknown>();
  let pending = true;
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => input => ({
    ...claudeFixture([])(input),
    async applyFlagSettings() {}, async setPermissionMode() {},
    async getSettings() { return pending ? first.promise : { applied: { model: "second" } }; },
  }) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  for (const model of ["first", "second"]) {
    await runtime.run("hello", {
      settings: { model, options: { permissions: "acceptEdits" } },
      signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
    });
    pending = false;
  }
  first.resolve({ applied: { model: "first" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.appliedSettings?.()?.model, "second");
  assert.equal(runtime.permissionSummary?.(), undefined);
});

test("Claude reports model, speed and permission events even without a settings reader", async t => {
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => claudeFixture([]) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const run = (text: string) => runtime.run(text, {
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  await run("native settings");
  assert.deepEqual(runtime.appliedSettings?.(), {
    model: "native", options: { speed: "fast", permissions: "acceptEdits" },
  });
  assert.equal(runtime.permissionSummary?.(), "acceptEdits");
  await run("native plan");
  assert.deepEqual(runtime.appliedSettings?.(), {
    model: "native", options: { speed: "fast", agentMode: "plan" },
  });
  assert.equal(runtime.permissionSummary?.(), "plan");
});

test("Claude retries uncertain flags even when the next turn restores the previous selection", async t => {
  const flags: unknown[] = [];
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => input => ({
    ...claudeFixture([])(input),
    async setPermissionMode() {},
    async applyFlagSettings(update) {
      flags.push(update);
      if (flags.length === 2) throw new Error("lost reply");
    },
  }) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const context = {
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  };
  const original = { model: "native" };
  await runtime.run("native settings", { ...context, settings: original });
  assert.equal(runtime.appliedSettings?.()?.model, "native");
  const failed = await runtime.run("change", { ...context,
    settings: { model: "small", options: { effort: "high", speed: "fast", ultracode: true } },
  });
  assert.equal(failed.outcome, "failed");
  assert.equal(runtime.appliedSettings?.()?.model, undefined);
  await runtime.run("restore", { ...context, settings: original });
  await runtime.run("unchanged", { ...context, settings: original });
  assert.deepEqual(flags, [
    { model: "native" },
    { model: "small", effortLevel: "high", fastMode: true, ultracode: true },
    { model: "native", effortLevel: null, fastMode: false, ultracode: false },
  ]);
});

test("Claude keeps live and next-turn flags consistent and drops superseded observations", async t => {
  const flags: unknown[] = [];
  const started = Promise.withResolvers<void>();
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => input => ({
    ...claudeFixture([])(input),
    async applyFlagSettings(update) { flags.push(update); },
    async getSettings() {
      if (flags.length === 1) return { applied: { model: "large", effort: "high", ultracode: true } };
      throw new Error("Settings temporarily unavailable");
    },
  }) });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const context = {
    signal: new AbortController().signal, saveSessionId() {}, update() { started.resolve(); }, async request() { throw new Error(); },
  };
  const turn = runtime.run("hold", { ...context, turnId: "held",
    settings: { model: "large", options: { speed: "fast", effort: "high", ultracode: true } },
  });
  await started.promise;
  assert.equal(runtime.appliedSettings?.()?.options?.effort, "high");
  await runtime.configureLive!({ options: { effort: "low" } });
  await runtime.configureLive!({ options: { effort: "low" } });
  assert.equal(runtime.appliedSettings?.()?.model, "large");
  assert.equal(runtime.appliedSettings?.()?.options?.effort, undefined);
  assert.equal(runtime.appliedSettings?.()?.options?.ultracode, undefined);
  await runtime.interrupt("held");
  await turn;
  await runtime.run("next", { ...context, settings: { model: "small" } });
  assert.deepEqual(flags, [
    { model: "large", fastMode: true, effortLevel: "high", ultracode: true },
    { effortLevel: "low", ultracode: true },
    { model: "small", fastMode: false, effortLevel: null, ultracode: false },
  ]);
});

test("a stalled Claude settings reader cannot hang a regular prompt or unlock Full access", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const launches: Options[] = [];
  const provider = claudeProvider({
    executable: process.execPath,
    resolveSettings() { started.resolve(); return new Promise<never>(() => {}); },
    loadQuery: async () => claudeFixture(launches),
  });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const result = runtime.run("hello", {
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  await started.promise;
  t.mock.timers.tick(12_000);
  assert.equal((await result).outcome, "completed");
  assert.equal(launches[0]?.allowDangerouslySkipPermissions, undefined);
});

test("Claude rechecks Auto-review restrictions before using a previously selected mode", async t => {
  let settings: ResolvedSettings | undefined = { effective: {}, sources: [], provenance: {} };
  const inputs: SDKUserMessage[] = [];
  const provider = claudeProvider({
    executable: process.execPath,
    resolveSettings: async () => settings,
    loadQuery: async () => input => ({
      ...claudeFixture([], inputs)(input),
      async setPermissionMode(mode) { return { mode }; },
    }),
  });
  const runtime = await provider.open({ cwd: process.cwd() });
  t.after(() => runtime.close());
  const run = () => runtime.run("auto", {
    settings: { options: { permissions: "auto" } },
    signal: new AbortController().signal, saveSessionId() {}, update() {}, async request() { throw new Error(); },
  });
  assert.equal((await run()).outcome, "completed");
  for (const restricted of [{ disableAutoMode: "disable" }, { permissions: { disableAutoMode: "disable" } }, undefined] as const) {
    settings = restricted && { effective: restricted, sources: [], provenance: {} };
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.match(result.error ?? "", /Auto-review/);
  }
  assert.equal(inputs.length, 1);
});
