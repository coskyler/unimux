import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { connect } from "./client.js";

test("the official Claude executable releases an idle process and resumes through the WebSocket", { timeout: 20_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-process-"));
  const streamedPrompts: string[] = [];
  const responseText = "UNIMUX_MOCK_OK";
  const api = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    if (request.method !== "POST" || !request.url?.startsWith("/v1/messages")) {
      response.writeHead(404).end();
      return;
    }
    if (request.url.startsWith("/v1/messages/count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 5 }));
      return;
    }
    const { stream, model, messages } = JSON.parse(Buffer.concat(body).toString()) as {
      stream?: boolean; model: string; messages: unknown;
    };
    const message = {
      id: `msg_unimux_fixture_${streamedPrompts.length + 1}`, type: "message", role: "assistant", model,
      stop_reason: null, stop_sequence: null, content: [], usage: { input_tokens: 5, output_tokens: 1 },
    };
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ...message, content: [{ type: "text", text: responseText }], stop_reason: "end_turn",
      }));
      return;
    }
    streamedPrompts.push(JSON.stringify(messages));
    // Anthropic Messages streaming format, including separate text deltas and the terminal stop reason.
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "UNIMUX_" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "MOCK_OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });

  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const config = join(dataDir, "claude-config");
  await mkdir(config);
  // Node runs test files in separate processes. Configure only this test's Claude subprocesses.
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
    ANTHROPIC_API_KEY: "unimux-local-fixture",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    NO_PROXY: "127.0.0.1,localhost",
  });
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "UNIMUX_CLAUDE_PATH"]) {
    delete process.env[name];
  }

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  t.after(async () => {
    await daemon?.close();
    const closed = once(api, "close");
    api.close();
    api.closeAllConnections();
    await closed;
    await rm(dataDir, { recursive: true, force: true });
  });

  const real = claudeProvider();
  let allowIdleRelease = false;
  const released = Promise.withResolvers<void>();
  let closedRuntimes = 0;
  daemon = await startDaemon({ dataDir, port: 0 }, [{
    ...real,
    async open(config) {
      const runtime = await real.open(config);
      return {
        get closed() { return runtime.closed; },
        run: (text, turn) => runtime.run(text, turn),
        interrupt: () => runtime.interrupt(),
        canReleaseIdle: () => allowIdleRelease && (runtime.canReleaseIdle?.() ?? false),
        async close() {
          await runtime.close();
          closedRuntimes++;
          released.resolve();
        },
      };
    },
  }], { idleTimeoutMs: 250 });
  const client = await connect(daemon.discovery);
  await client.rpc("provider.details", { provider: "claude", cwd: dataDir });
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { provider: "claude", cwd: dataDir });
  await client.rpc("session.subscribe", { sessionId });
  async function checkTurn(clientMessageId: string, text: string) {
    const { turnId } = await client.rpc<{ turnId: string }>("session.send", { sessionId, clientMessageId, text });
    const result = await client.event((event) =>
      event.type === "session.status" && event.turnId === turnId && event.outcome !== undefined, 10_000);
    assert.ok(result.type === "session.status" && result.outcome === "completed",
      result.type === "session.status" ? result.error : undefined);
    assert.equal(client.events.flatMap((event) =>
      event.type === "message.assistant" && event.turnId === turnId ? [event.text] : []).join(""), responseText);
  }

  await checkTurn("first", "Reply to the first fixture prompt.");
  await client.rpc("session.configure", { sessionId, settings: { model: "sonnet", options: { effort: "high",
    agentMode: "plan", speed: "normal", permissions: "acceptEdits" } } });
  await checkTurn("second", "Reply to the second fixture prompt.");
  assert.equal(closedRuntimes, 0);
  allowIdleRelease = true;
  await released.promise;
  assert.equal(closedRuntimes, 1, "the idle Claude runtime should be released");
  const idle = await client.rpc<{ session: SessionSummary }>("session.subscribe", { sessionId });
  assert.equal(idle.session.status, "idle");
  assert.equal(idle.session.options?.agentMode, "plan");
  await client.rpc("session.configure", { sessionId, settings: { model: "haiku", options: { agentMode: "agent" } } });
  await checkTurn("third", "Reply to the third fixture prompt.");
  assert.ok(streamedPrompts.some((body) =>
    body.includes("first fixture prompt") && body.includes("second fixture prompt") && body.includes("third fixture prompt")));
});
