import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { QuotaRetry } from "../src/services/agent/providers/quota-http.js";

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "unimux-usage-sdk-"));
  const previous = process.env;
  process.env = { ...previous, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "fixture-token" };
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete process.env[key];
  t.after(async () => { process.env = previous; await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "test-org" } }));
  const http = t.mock.method(globalThis, "fetch", async () => Response.json({ five_hour: { utilization: 90 } }));
  const launches: unknown[] = [];
  const reads: unknown[] = [];
  let closed = 0;
  function reader(reply?: () => unknown) {
    const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => ({ options }) => {
      launches.push({ persist: options.persistSession, tools: options.tools, hooks: options.settings,
        isolated: options.strictMcpConfig, env: options.env?.CLAUDE_CONFIG_DIR });
      return {
        async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() { closed++; },
        ...(reply && { async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(request: unknown) {
          reads.push(request);
          return reply();
        } }),
      };
    } });
    return provider.readUsage!();
  }
  return { dir, http, launches, reads, reader, closed: () => closed };
}

const native = { rate_limits_available: true, rate_limits: {
  five_hour: { utilization: 14 }, seven_day: { utilization: 22 }, cedar_ember: null,
  limits: [{ kind: "weekly_scoped", percent: 32, scope: { model: { display_name: "Test model" } } }],
}, behaviors: { private: "unrelated" } };

test("Claude reads only native plan limits with no persistent session, transcript scan or second request", async t => {
  const state = await fixture(t);
  const usage = await state.reader(() => native);
  assert.deepEqual(state.launches, [{ persist: false, tools: [], hooks: { disableAllHooks: true }, isolated: true, env: state.dir }]);
  assert.deepEqual(state.reads, [{ skipBehaviors: true }]);
  assert.equal(state.closed(), 1);
  assert.ok(Array.isArray(usage));
  assert.deepEqual(usage.map(w => [w.used, w.bucket?.name]), [[14, undefined], [22, undefined], [32, "Test model"]]);
  assert.ok(!JSON.stringify(usage).includes("unrelated"));
  assert.equal(state.http.mock.callCount(), 0);
});

test("Claude honors explicit native unavailability and skips subscription probes for third-party accounts", async t => {
  const state = await fixture(t);
  assert.equal(await state.reader(() => ({ rate_limits_available: false, rate_limits: null })), undefined);
  process.env.ANTHROPIC_API_KEY = "synthetic";
  assert.equal(await state.reader(() => native), undefined);
  assert.equal(state.launches.length, 1);
  assert.equal(state.http.mock.callCount(), 0);
});

test("Claude reads model_scoped SDK windows and merges matching server rows without losing distinct surfaces", async t => {
  const state = await fixture(t);
  const usage = await state.reader(() => ({ rate_limits_available: true, rate_limits: {
    cedar_ember: null,
    seven_day_opus: { utilization: 1 },
    model_scoped: [
      { display_name: "Opus", utilization: 2, resets_at: "2031-01-01T00:00:00Z" },
      { display_name: "New family", utilization: 3 },
      { display_name: "", utilization: 66 },
    ],
    limits: [
      { kind: "weekly_scoped", percent: 4, scope: { model: { display_name: "Opus" } } },
      { kind: "weekly_scoped", percent: 5, scope: { surface: { display_name: "Opus" } } },
    ],
  } }));
  assert.ok(Array.isArray(usage));
  assert.deepEqual(usage.map(w => [w.bucket?.id, w.bucket?.name, w.used, w.resetsAt]), [
    ["seven_day_opus", "Opus", 4, "2031-01-01T00:00:00.000Z"],
    ["seven_day_new_family", "New family", 3, undefined],
    ["surface:opus", "Opus", 5, undefined],
  ]);
  assert.equal(state.http.mock.callCount(), 0);
});

test("Claude falls back on an absent, rejected or malformed usage control and preserves quota backoff", async t => {
  const state = await fixture(t);
  for (const result of [undefined, () => { throw new Error("unsupported"); }, () => ({ rate_limits_available: true, rate_limits: "bad" })]) {
    const usage = await state.reader(result);
    assert.ok(Array.isArray(usage));
    assert.deepEqual(usage.map(w => w.used), [90]);
  }
  assert.equal(state.closed(), 3);
  assert.equal(state.http.mock.callCount(), 3);
  state.http.mock.mockImplementation(async () => new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
  await assert.rejects(state.reader(), QuotaRetry);
});

test("Claude verifies reset grants through the account-bound read and keeps valid native windows if it fails", async t => {
  const state = await fixture(t);
  const credits = { eligible: true, grants: [{ id: "grant", resets_left: 1, usable_now: true, type: "session" }] };
  const withGrants = () => ({ ...native, rate_limits: { ...native.rate_limits, cedar_ember: credits } });
  state.http.mock.mockImplementation(async () => Response.json({ cedar_ember: credits }));
  const usage = await state.reader(withGrants);
  assert.ok(usage && !Array.isArray(usage));
  assert.deepEqual(usage.windows.map(w => w.used), [14, 22, 32]);
  assert.equal(usage.offers[0]?.count, 1);
  assert.equal(state.http.mock.callCount(), 1);
  await writeFile(join(state.dir, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "different" } }));
  await assert.rejects(usage.offers[0]!.redeem!("request"), /Account changed/);
  assert.equal(state.http.mock.callCount(), 1);
  state.http.mock.mockImplementation(async () => { throw new Error("offline"); });
  const windows = await state.reader(withGrants);
  assert.ok(Array.isArray(windows));
  assert.deepEqual(windows.map(w => w.used), [14, 22, 32]);
});

test("Claude reset labels follow matching meter identities and never assume a model from the campaign", async t => {
  const state = await fixture(t);
  state.http.mock.mockImplementation(async () => Response.json({
    model_scoped: [{ display_name: "ACME Pro", utilization: 22 }],
    cedar_ember: { eligible: true, grants: [
      { id: "named", clears: ["seven_day_acme_pro"], gives_back_weekly: true },
      { id: "unknown", label: "Special reset for another campaign", gives_back_weekly: true },
    ].map(g => ({ ...g, resets_left: 1, usable_now: true })) },
  }));
  const usage = await state.reader();
  assert.ok(usage && !Array.isArray(usage));
  assert.deepEqual(usage.offers.map(o => [o.label, o.description]), [
    ["ACME Pro reset", "Refills your ACME Pro limit. Restores ACME Pro’s share of your weekly limit."],
    ["Weekly share reset", "Restores a share of your weekly limit."],
  ]);
});

test("a managed Claude reader never falls back across a failed runtime identity check", async t => {
  const state = await fixture(t);
  let closed = false;
  let read = false;
  const provider = claudeProvider({
    executable: process.execPath, context: { loginId: "managed", directory: state.dir, verify() {} },
    loadQuery: async () => () => ({
      async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() { closed = true; },
      async accountInfo() { return {}; },
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { read = true; return native; },
    }),
  });
  await assert.rejects(provider.readUsage!(), /verify this Claude login/);
  assert.equal(read, false);
  assert.equal(state.http.mock.callCount(), 0);
  assert.equal(closed, true);
});
