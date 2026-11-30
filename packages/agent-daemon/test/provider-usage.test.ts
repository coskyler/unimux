import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { QuotaWindow } from "@unimux/agent-protocol";
import { readClaudeUsage } from "../src/providers/claude/usage.js";
import { codexUsageEvent, readCodexUsage } from "../src/providers/codex/usage.js";
import { ProviderUsage, USAGE_POLL_MS } from "../src/providers/usage.js";

test("watchers share the five-minute poll, and a live window wins over a pending snapshot", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const first = Promise.withResolvers<QuotaWindow[]>();
  let calls = 0;
  const usage = new ProviderUsage(async () => ++calls === 1 ? first.promise : [{ label: "Weekly", used: 23 }]);
  const a: QuotaWindow[][] = [], b: QuotaWindow[][] = [];
  const stopA = usage.watch(windows => a.push(windows));
  const stopB = usage.watch(windows => b.push(windows));
  assert.equal(calls, 1);
  usage.observer()([{ label: "Session", used: 34 }]);
  first.resolve([{ label: "Session", used: 20 }, { label: "Weekly", used: 22 }]);
  await flush();
  assert.deepEqual(a.at(-1), [{ label: "Session", used: 34 }, { label: "Weekly", used: 22 }]);
  assert.deepEqual(a, b);
  stopA();
  t.mock.timers.tick(USAGE_POLL_MS - 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(b.at(-1), [{ label: "Weekly", used: 23 }]);
  assert.equal(a.length, 2);
  stopB();
  t.mock.timers.tick(2 * USAGE_POLL_MS);
  assert.equal(calls, 2);
  const stop = usage.watch(() => {});
  assert.equal(calls, 3);
  stop();
});

test("an old login's poll and session cannot repopulate a newly signed-in account", async () => {
  const old = Promise.withResolvers<QuotaWindow[]>();
  let calls = 0;
  const usage = new ProviderUsage(async () => ++calls === 1 ? old.promise : [{ label: "Session", used: 2 }]);
  const stale = usage.observer();
  const seen: QuotaWindow[][] = [];
  const stop = usage.watch(w => seen.push(w));
  usage.invalidate();
  old.resolve([{ label: "Weekly", used: 99 }]);
  stale([{ label: "Session", used: 93 }]);
  await flush();
  assert.deepEqual(seen, [[], [{ label: "Session", used: 2 }]]);
  stop();
});

test("native account quota readers use fixed HTTPS origins and normalize only supported windows", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-quota-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Tests run in an isolated Node process. Only synthetic credentials reach this fetch mock.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"]) delete process.env[key];
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture-claude";
  process.env.CODEX_HOME = dir;
  await writeFile(join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt",
    tokens: { access_token: "fixture-codex", account_id: "fixture-account" } }));
  const requests = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(init.redirect, "error");
    if (url === "https://api.anthropic.com/api/oauth/usage") {
      assert.equal(headers.get("authorization"), "Bearer fixture-claude");
      return Response.json({ five_hour: { utilization: 12 }, seven_day: { utilization: 31 } });
    }
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(headers.get("authorization"), "Bearer fixture-codex");
    assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
    return Response.json({ rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 604800 } } });
  });
  assert.deepEqual(await readClaudeUsage(), [{ label: "Session", used: 12 }, { label: "Weekly", used: 31 }]);
  assert.deepEqual(await readCodexUsage(), [{ label: "Weekly", used: 42 }]);
  assert.deepEqual(codexUsageEvent({ rateLimits: { limitId: "other", primary: { usedPercent: 88 } } }), []);
  await writeFile(join(dir, "auth.json"), "{}");
  assert.equal(await readCodexUsage(), undefined);
  assert.equal(requests.mock.callCount(), 2);
});
