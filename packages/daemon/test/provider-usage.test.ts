import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { QuotaWindow, UsageReport } from "@unimux/daemon-protocol";
import { claudeUsageEvent, readClaudeUsage } from "../src/services/agent/providers/claude/usage.js";
import { codexResetCredits, codexUsageEvent, codexUsageSnapshot, readCodexUsage } from "../src/services/agent/providers/codex/usage.js";
import { QuotaAuth, QuotaRetry } from "../src/services/agent/providers/quota-http.js";
import { ProviderUsage, USAGE_POLL_MS } from "../src/services/agent/providers/usage.js";

const sessionQuota = { id: "primary", label: "Session", shortLabel: "sess", order: 0 };
const weeklyQuota = { id: "secondary", label: "Weekly", shortLabel: "wk", order: 1 };

test("watchers share the five-minute poll, and a live window wins over a pending snapshot", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const first = Promise.withResolvers<QuotaWindow[]>();
  let calls = 0;
  const usage = new ProviderUsage(async () => ++calls === 1 ? first.promise : [{ ...weeklyQuota, used: 23 }]);
  const a: QuotaWindow[][] = [], b: QuotaWindow[][] = [];
  const stopA = usage.watch(windows => a.push(windows));
  const stopB = usage.watch(windows => b.push(windows));
  assert.equal(calls, 1);
  usage.observer()({ type: "update", windows: [{ ...sessionQuota, used: 34 }] });
  first.resolve([{ ...sessionQuota, used: 20 }, { ...weeklyQuota, used: 22 }]);
  await flush();
  assert.deepEqual(a.at(-1), [{ ...sessionQuota, used: 34 }, { ...weeklyQuota, used: 22 }]);
  assert.deepEqual(a, b);
  stopA();
  t.mock.timers.tick(USAGE_POLL_MS - 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(b.at(-1), [{ ...weeklyQuota, used: 23 }]);
  assert.equal(a.length, 2);
  stopB();
  t.mock.timers.tick(2 * USAGE_POLL_MS);
  assert.equal(calls, 2);
  const stop = usage.watch(() => {});
  assert.equal(calls, 3);
  stop();
});

test("failed and empty reads retry after a minute, then resume normal polling", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let calls = 0;
  const usage = new ProviderUsage(async () => {
    if (++calls === 2) throw new Error("offline");
    if (calls === 3) return [];
    return [{ ...sessionQuota, used: calls === 1 ? 94 : 100 }];
  });
  const seen: UsageReport[] = [];
  const stop = usage.watch((windows, details) => seen.push({ windows, ...details }));
  await flush();
  for (const delay of [USAGE_POLL_MS, 60_000, 60_000, USAGE_POLL_MS]) {
    const before = calls;
    t.mock.timers.tick(delay - 1);
    assert.equal(calls, before);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls, before + 1);
  }
  assert.deepEqual(seen.map(r => [r.windows[0]?.used, r.issue]), [
    [94, undefined], [94, "unavailable"], [94, "unavailable"], [100, undefined], [100, undefined],
  ]);
  stop();
});

test("retry deadlines replace the poll interval and constrain reset and manual reads", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let calls = 0;
  const usage = new ProviderUsage(async () => {
    if (++calls === 1) throw new QuotaRetry(Date.now() + 10_000);
    if (calls === 2) throw new QuotaRetry(Date.now() + 400_000);
    if (calls === 3) throw new QuotaRetry(Date.now());
    if (calls === 4) throw new QuotaAuth();
    return undefined;
  });
  const stop = usage.watch(() => {});
  await flush();
  usage.observer()({ type: "update", windows: [{ ...sessionQuota, used: 100, resetsAt: new Date(5_000).toISOString() }] });
  for (const delay of [10_000, 400_000, 60_000, USAGE_POLL_MS, USAGE_POLL_MS]) {
    const before = calls;
    t.mock.timers.tick(delay - 1);
    if (before <= 2) await usage.refresh();
    assert.equal(calls, before);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls, before + 1);
  }
  stop();
});

test("live and snapshot reset times share one timer and expired windows do not loop", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let calls = 0;
  const usage = new ProviderUsage(async () => {
    calls++;
    return [{ ...weeklyQuota, used: 99, resetsAt: new Date(9_000).toISOString() }];
  });
  const stop = usage.watch(() => {});
  await flush();
  usage.observer()({ type: "update", windows: [{ ...sessionQuota, used: 100, resetsAt: new Date(3_000).toISOString() }] });
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(calls, 2);
  t.mock.timers.tick(6_000);
  await flush();
  assert.equal(calls, 3);
  t.mock.timers.tick(USAGE_POLL_MS - 1);
  assert.equal(calls, 3);
  stop();
});

test("Claude requests a read only when a rejection lacks a usable measurement", () => {
  const rateLimitType = "five_hour";
  assert.equal(claudeUsageEvent({ status: "allowed_warning", rateLimitType }), undefined);
  assert.deepEqual(claudeUsageEvent({ status: "rejected", rateLimitType }), { type: "refresh" });
  const measured = claudeUsageEvent({ status: "rejected", rateLimitType, utilization: 1 });
  assert.ok(measured?.type === "update");
  assert.equal(measured.windows[0]?.used, 100);
});

test("session refresh signals share reads, respect provider cooldowns and wait for watchers", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let calls = 0;
  const usage = new ProviderUsage(async () => {
    if (++calls === 3) throw new QuotaRetry(Date.now() + 90_000);
    return [{ ...sessionQuota, used: calls === 1 ? 94 : 100 }];
  });
  const signal = () => usage.observer()({ type: "refresh" });
  let used: number | undefined;
  const stop = usage.watch(windows => { used = windows[0]?.used; });
  await flush();
  assert.equal(used, 94);
  for (let i = 0; i < 50; i++) signal();
  await flush();
  signal();
  assert.equal(used, 100);
  assert.equal(calls, 2);
  t.mock.timers.tick(15_000);
  signal();
  await flush();
  assert.equal(calls, 3);
  t.mock.timers.tick(89_999);
  signal();
  assert.equal(calls, 3);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 4);
  stop();
  t.mock.timers.tick(15_000);
  signal();
  assert.equal(calls, 4);
  const unwatch = usage.watch(() => {});
  assert.equal(calls, 5);
  unwatch();
});

test("an old login's poll and session cannot repopulate a newly signed-in account", async () => {
  const old = Promise.withResolvers<QuotaWindow[]>();
  let calls = 0;
  const usage = new ProviderUsage(async () => ++calls === 1 ? old.promise : [{ ...sessionQuota, used: 2 }]);
  const stale = usage.observer();
  const seen: QuotaWindow[][] = [];
  const stop = usage.watch(w => seen.push(w));
  usage.invalidate();
  old.resolve([{ ...weeklyQuota, used: 99 }]);
  stale({ type: "update", windows: [{ ...sessionQuota, used: 93 }] });
  await flush();
  stale({ type: "refresh" });
  assert.equal(calls, 2);
  assert.deepEqual(seen, [[], [{ ...sessionQuota, used: 2 }]]);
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
    if (url === "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1") {
      assert.equal(headers.get("authorization"), "Bearer fixture-claude");
      return Response.json({ five_hour: { utilization: 12 }, seven_day: { utilization: 31 } });
    }
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(headers.get("authorization"), "Bearer fixture-codex");
    assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
    return Response.json({ rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 604800 } } });
  });
  assert.deepEqual(await readClaudeUsage(), [{ ...sessionQuota, id: "five_hour", used: 12 }, { ...weeklyQuota, id: "seven_day", used: 31 }]);
  assert.deepEqual(await readCodexUsage(), [{ ...weeklyQuota, id: "primary", order: 0, used: 42 }]);
  assert.deepEqual(codexUsageEvent({ rateLimits: { limitId: "other", primary: { usedPercent: 88 } } }), [{ ...sessionQuota, bucket: { id: "other", name: "other" }, used: 88 }]);
  await writeFile(join(dir, "auth.json"), "{}");
  assert.equal(await readCodexUsage(), undefined);
  assert.equal(requests.mock.callCount(), 2);
});

test("native model-specific quota buckets are independent and legacy model limits reconcile with scoped rows", async () => {
  const { claudeQuotaWindows } = await import("../src/services/agent/providers/claude/usage.js");
  const { codexQuotaWindows } = await import("../src/services/agent/providers/codex/usage.js");
  assert.deepEqual(claudeQuotaWindows({seven_day:{utilization:20}, seven_day_opus:{utilization:1}, limits:[
    {kind:"weekly_scoped", percent:34, scope:{model:{display_name:"Opus"}}},
    {kind:"weekly_scoped", percent:4, scope:{model:{id:"sonnet",display_name:"Sonnet"}}},
  ]}), [
    {...weeklyQuota, id: "seven_day", used: 20}, {...weeklyQuota, id: "seven_day", used: 34,bucket:{id:"seven_day_opus",name:"Opus"}},
    {...weeklyQuota, id: "seven_day", used: 4,bucket:{id:"model:sonnet",name:"Sonnet"}},
  ]);
  const windows = codexQuotaWindows({ rate_limit:{primary_window:{used_percent:12}}, additional_rate_limits:[
    {metered_feature:"model",limit_name:"Special model",rate_limit:{primary_window:{used_percent:25}}},
  ]});
  assert.equal(windows.length,2);
  assert.equal(windows[1]?.bucket?.name,"Special model");
  const usage = new ProviderUsage(async () => windows);
  const snapshots: QuotaWindow[][] = [];
  const stop = usage.watch(value=>snapshots.push(value));
  await flush();
  usage.observer()({ type: "update", windows: [{...sessionQuota,used:65,bucket:{id:"model",name:"Special model"}}] });
  assert.deepEqual(snapshots.at(-1)?.map(w=>w.used),[12,65]);
  stop();
});

test("Codex quota snapshots use the native bucket map and fall back to a single reported limit", () => {
  const rateLimits = { primary: { usedPercent: 7 } };
  assert.deepEqual(codexUsageSnapshot({ rateLimits, rateLimitsByLimitId: null }), [{ ...sessionQuota, used: 7 }]);
  assert.deepEqual(codexUsageSnapshot({ rateLimits, rateLimitsByLimitId: { special: rateLimits } }), [
    { ...sessionQuota, bucket: { id: "special", name: "special" }, used: 7 },
  ]);
});

test("manual quota refresh coalesces across windows, retains failed reads and respects backoff", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const usage = new ProviderUsage(async () => {
    if (++count === 2) {await gate.promise; throw new QuotaRetry(3000);}
    if (count === 3) throw new QuotaAuth();
    return [{...sessionQuota,used:10}];
  });
  const seen:import("@unimux/daemon-protocol").UsageReport[] = [];
  const stop = usage.watch((windows,details)=>seen.push({windows,...details}));
  await flush();
  const first = usage.refresh();
  assert.equal(usage.refresh(),first);
  gate.resolve();
  await first;
  await usage.refresh();
  assert.equal(count,2);
  assert.equal(seen.at(-1)?.issue,"rateLimited");
  assert.equal(seen.at(-1)?.windows[0]?.used,10);
  t.mock.timers.tick(2000);
  await usage.refresh();
  assert.equal(seen.at(-1)?.issue,"auth");
  await usage.refresh();
  assert.equal(seen.at(-1)?.issue,undefined);
  stop();
});

test("Claude reset offers are scoped and consumed once, followed by an authoritative refresh", async t => {
  const dir = await mkdtemp(join(tmpdir(),"usage-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  process.env.CLAUDE_CONFIG_DIR=dir;
  process.env.CLAUDE_CODE_OAUTH_TOKEN="fixture";
  await writeFile(join(dir,".claude.json"),JSON.stringify({oauthAccount:{organizationUuid:"org-1"}}));
  let spent = 0;
  t.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(new Headers(init.headers).get("user-agent"), "claude-cli/2.1.332 (external, cli) Unimux");
    if (init.method==="POST") {
      assert.equal(url,"https://api.anthropic.com/api/organizations/org-1/reset_rate_limits");
      const payload=JSON.parse(String(init.body));
      assert.equal(payload.grant_id,"preferred");
      assert.equal(payload.program,"cedar_ember");
      assert.ok(payload.request_id);
      spent++;
      return Response.json({result:"reset"});
    }
    const grants = [
      {id:"all",type:"full",ends_at:"2099-01-01T00:00:00Z"}, {id:"opus",clears:["seven_day_opus"]},
      {id:"preferred",label:"Bonus Opus reset",clears:["seven_day_opus"]},
      { id: "fable", label: "Use your complimentary Fable reset to restore your session and weekly allowance",
        type: "full", clears: ["five_hour", "seven_day_overage_included"], gives_back_weekly: true },
      {id:"unused",type:"unknown"},
      {id:"expired",type:"session",ends_at:"2001-01-01T00:00:00Z"}, {id:"blocked",type:"full",paused:true},
    ].map(g=>({...g,resets_left:1,usable_now:true}));
    return Response.json({seven_day:{utilization:82},seven_day_opus:{utilization:spent?0:90},
      cedar_ember:{eligible:true,next_grant_id:"preferred",grants:spent?grants.slice(0,1):grants}});
  });
  const usage = new ProviderUsage(() => readClaudeUsage({ version: async () => "2.1.332" }));
  const reports:import("@unimux/daemon-protocol").UsageReport[] = [];
  const stop=usage.watch((windows,details)=>reports.push({windows,...details}));
  await usage.refresh();
  const offers=reports.at(-1)!.resets!;
  assert.deepEqual(offers.map(o => o.label), ["Opus reset", "Full reset", "Fable reset", "Full reset"]);
  assert.equal(offers[0]!.description, "Refills only your Opus weekly limit.");
  assert.equal(offers[1]!.description, "Refills your session and weekly limits.");
  assert.equal(offers[2]!.description, "Refills your session and Fable limits. Restores Fable’s share of your weekly limit.");
  assert.ok(offers.every(row => !("groupKey" in row) && !("redeem" in row)));
  assert.equal(offers[0]!.count, 2);
  assert.equal(Date.parse(offers[1]!.expiresAt!), Date.UTC(2099, 0, 1));
  assert.equal(offers[3]!.blockedReason, "Paused by Claude");
  await assert.rejects(usage.reset(offers[3]!.id), /Usage changed/);
  const reset=usage.reset(offers[0]!.id);
  await assert.rejects(usage.reset(offers[1]!.id),/Usage changed/);
  assert.equal(await reset,"reset");
  assert.equal(spent,1);
  assert.deepEqual(reports.at(-1)?.windows.map(w=>w.used),[82,0]);
  assert.equal(reports.at(-1)?.resets?.length,1);
  await assert.rejects(usage.reset(offers[0]!.id),/Usage changed/);
  stop();
});

test("a credit expiry refreshes the balance before the regular poll", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let reads = 0;
  const usage = new ProviderUsage(async () => {
    reads++;
    return { windows: [{ ...sessionQuota, used: 50 }], offers: [{
      groupKey: "burst", label: "Burst reset", description: "Refills burst capacity.", count: 1,
      expiresAt: new Date(3_000).toISOString(), redeem: async () => "reset",
    }] };
  });
  const balances: number[] = [];
  const stop = usage.watch((_, {resets}) => balances.push(resets?.length ?? 0));
  await flush();
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(reads, 2);
  assert.equal(balances[0], 1);
  assert.deepEqual([...new Set(balances.slice(1))], [0]);
  stop();
});

test("Codex distinguishes non-expiring credits from incomplete expiry information", () => {
  const credits = [{ status: "available", expiresAt: null }];
  assert.equal(codexResetCredits({ availableCount: 1, credits })![0]!.expiresAt, null);
  assert.equal(codexResetCredits({ availableCount: 2, credits })![0]!.expiresAt, undefined);
  assert.equal(codexResetCredits({ availableCount: 1 })![0]!.expiresAt, undefined);
  assert.deepEqual(codexResetCredits({ availableCount: 0 }), []);
  assert.equal(codexResetCredits(undefined), undefined);
});

test("Codex only describes the selected reset when the balance identifies its effect", () => {
  const credits = [{ status: "available", title: " One-time reset ", description: "Refills your allowance." }];
  const [single] = codexResetCredits({ availableCount: 1, credits })!;
  assert.equal(single?.label, "One-time reset");
  assert.equal(single?.description, "Refills your allowance.");
  const [partial] = codexResetCredits({ availableCount: 3, credits })!;
  assert.equal(partial?.label, "Account reset");
  assert.equal(partial?.count, 3);
});

test("Claude distinguishes surface rejection, exhausted grants and limits that cannot be reset yet", async t => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture";
  const dir = await mkdtemp(join(tmpdir(), "usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.CLAUDE_CONFIG_DIR = dir;
  let program: object = { eligible: false, ineligible_reason: "surface", grants: [] };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    limits: [{ kind: "weekly_scoped", percent: 42, scope: { model: { display_name: "Fable" } } }],
    cedar_ember: program,
  }));
  const usage = new ProviderUsage(readClaudeUsage);
  let report: UsageReport = { windows: [] };
  const stop = usage.watch((windows, details) => { report = { windows, ...details }; });
  await usage.refresh();
  assert.equal(report.windows[0]?.bucket?.name, "Fable");
  assert.equal(report.resets, undefined);
  const grant = { id: "fable", resets_left: 0, gives_back_weekly: true, usable_now: false };
  program = { eligible: true, grants: [grant] };
  await usage.refresh();
  assert.deepEqual(report.resets, []);
  program = { eligible: true, at_limit: false, grants: [
    { ...grant, resets_left: 1, use_requires_limit: true },
    { id: "week", type: "weekly", resets_left: 2, usable_now: true },
  ] };
  await usage.refresh();
  const blocked = (report as UsageReport).resets!;
  assert.deepEqual(blocked.map(o => o.blockedReason), ["Available when you reach the limit", "Couldn’t verify your Claude account"]);
  for (const row of blocked) await assert.rejects(usage.reset(row.id), /Usage changed/);
  stop();
});

test("group by adapter key and availability, refresh after cooldown and only redeem the confirmed target", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const spent: string[] = [];
  const offer = (id: string, time: number) => ({
    groupKey: "burst", label: "Burst reset", description: "Refills burst capacity.", count: 1, expiresAt: new Date(time).toISOString(),
    async redeem() { spent.push(id); return "reset" as const; },
  });
  const usage = new ProviderUsage(async () => ({ windows: [], offers: [
    offer("first", 6000), { ...offer("second", 6000), label: "Equivalent bonus" }, offer("third", 8000),
    { ...offer("different", 6000), groupKey: "other" },
    Date.now() < 3000 ? { groupKey: "burst", label: "Burst reset", description: "Refills burst capacity.", count: 1, expiresAt: new Date(6000).toISOString(),
      blockedReason: "Burst refill ready", availableAt: new Date(3000).toISOString() } : offer("later", 6000),
  ] }));
  let rows: NonNullable<UsageReport["resets"]> = [];
  const stop = usage.watch((_, { resets }) => { rows = resets ?? []; });
  await flush();
  assert.deepEqual(rows.map(r => r.count), [2, 1, 1, 1]);
  const stale = rows[0]!.id;
  t.mock.timers.tick(2000);
  await flush();
  assert.deepEqual(rows.map(r => r.count), [3, 1, 1]);
  await assert.rejects(usage.reset(stale), /Usage changed/);
  await usage.reset(rows[0]!.id);
  assert.deepEqual(spent, ["first"]);
  stop();
});

test("Codex keeps distinct periods in both quota sources, including non-weekly multi-day limits", async () => {
  const { codexQuotaWindows } = await import("../src/services/agent/providers/codex/usage.js");
  const periods = [
    { id: "primary", label: "Daily", shortLabel: "day", order: 0, used: 8 },
    { id: "secondary", label: "14 days", shortLabel: "14d", order: 1, used: 23 },
  ];
  assert.deepEqual(codexQuotaWindows({ rate_limit: {
    primary_window: { used_percent: 8, limit_window_seconds: 86400 },
    secondary_window: { used_percent: 23, limit_window_seconds: 14 * 86400 },
  } }), periods);
  assert.deepEqual(codexUsageEvent({ rateLimits: {
    primary: { usedPercent: 8, windowDurationMins: 1440 },
    secondary: { usedPercent: 23, windowDurationMins: 14 * 1440 },
  } }), periods);
});

test("live usage patches address a window by bucket and ID even if display labels collide or change", async () => {
  const quota = { label: "Daily", shortLabel: "day", order: 0 };
  const usage = new ProviderUsage(async () => [
    { ...quota, id: "a", used: 10 }, { ...quota, id: "b", used: 20 },
  ]);
  const snapshots: QuotaWindow[][] = [];
  const stop = usage.watch(rows => snapshots.push(rows));
  await usage.refresh();
  assert.equal(snapshots.at(-1)?.length, 2);
  usage.observer()({ type: "update", windows: [{ id: "a", label: "Per day", shortLabel: "1d", order: 0, used: 45 }] });
  assert.deepEqual(snapshots.at(-1)?.map(row => [row.label, row.used]), [["Per day", 45], ["Daily", 20]]);
  stop();
});
