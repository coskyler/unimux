import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { claudeApiFixture } from "./fixtures/claude-api.js";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { hostTest } from "./fixtures/host-test.js";
import { claudeDefinition } from "../src/services/agent/providers/claude/adapter.js";

hostTest("the official Claude executable releases an idle process and resumes through the WebSocket", { timeout: 20_000 }, async (t, { startDaemon, connect }) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-process-"));
  const { api, executable, responseText, streamedPrompts, url } = await claudeApiFixture();
  const config = join(dataDir, "claude-config");
  await mkdir(config);
  // Node runs test files in separate processes. Configure only this test's Claude subprocesses.
  Object.assign(process.env, {
    PATH: [dirname(executable), process.env.PATH].join(delimiter),
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: url,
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

  let allowIdleRelease = false;
  const released = Promise.withResolvers<void>();
  let closedRuntimes = 0;
  daemon = await startDaemon({ dataDir, port: 0 }, [{
    ...claudeDefinition,
    createLogin(context) {
      const real = claudeDefinition.createLogin(context);
      return {
        ...real,
        async open(config) {
          const runtime = await real.open(config);
          return {
            get closed() { return runtime.closed; },
            run: (text, turn) => runtime.run(text, turn),
            interrupt: turnId => runtime.interrupt(turnId),
            canReleaseIdle: () => allowIdleRelease && (runtime.canReleaseIdle?.() ?? false),
            async close() {
              await runtime.close();
              closedRuntimes++;
              released.resolve();
            },
          };
        },
      };
    },
  }], { idleTimeoutMs: 250 });
  const client = await connect(daemon.discovery);
  await client.rpc("login.details", { loginId: "claude", cwd: dataDir });
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "claude", cwd: dataDir });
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
