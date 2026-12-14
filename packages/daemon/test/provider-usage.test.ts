import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { QuotaWindow } from "@unimux/daemon-protocol";
import { readClaudeUsage } from "../src/services/agent/providers/claude/usage.js";
import { codexResetCredits, codexUsageEvent, codexUsageSnapshot, readCodexUsage } from "../src/services/agent/providers/codex/usage.js";
import { ProviderUsage, USAGE_POLL_MS } from "../src/services/agent/providers/usage.js";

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
    if (url === "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1") {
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
  assert.deepEqual(codexUsageEvent({ rateLimits: { limitId: "other", primary: { usedPercent: 88 } } }), [{ label: "Session", bucket: { id: "other", name: "other" }, used: 88 }]);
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
    {label:"Weekly",used:20}, {label:"Weekly",used:34,bucket:{id:"seven_day_opus",name:"Opus"}},
    {label:"Weekly",used:4,bucket:{id:"model:sonnet",name:"Sonnet"}},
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
  usage.observer()([{label:"Session",used:65,bucket:{id:"model",name:"Special model"}}]);
  assert.deepEqual(snapshots.at(-1)?.map(w=>w.used),[12,65]);
  stop();
});

test("Codex quota snapshots use the native bucket map and fall back to a single reported limit", () => {
  const rateLimits = { primary: { usedPercent: 7 } };
  assert.deepEqual(codexUsageSnapshot({ rateLimits, rateLimitsByLimitId: null }), [{ label: "Session", used: 7 }]);
  assert.deepEqual(codexUsageSnapshot({ rateLimits, rateLimitsByLimitId: { special: rateLimits } }), [
    { label: "Session", bucket: { id: "special", name: "special" }, used: 7 },
  ]);
});

test("manual quota refresh coalesces across windows, retains failed reads and respects backoff", async t => {
  const {QuotaRetry,QuotaAuth} = await import("../src/services/agent/providers/quota-http.js");
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const usage = new ProviderUsage(async () => {
    if (++count === 2) {await gate.promise; throw new QuotaRetry(3000);}
    if (count === 3) throw new QuotaAuth();
    return [{label:"Session",used:10}];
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
      assert.equal(payload.grant_id,"opus");
      assert.equal(payload.program,"cedar_ember");
      assert.ok(payload.request_id);
      spent++;
      return Response.json({result:"reset"});
    }
    const grants = [
      {id:"all",type:"full",ends_at:"2099-01-01T00:00:00Z"}, {id:"opus",clears:["seven_day_opus"]},
      {id:"fable",type:"full",clears:["five_hour","seven_day_overage_included"],gives_back_weekly:true}, {id:"unused",type:"unknown"},
      {id:"expired",type:"session",ends_at:"2001-01-01T00:00:00Z"}, {id:"blocked",type:"full",paused:true},
    ].map(g=>({...g,resets_left:1,usable_now:true}));
    return Response.json({seven_day:{utilization:82},seven_day_opus:{utilization:spent?0:90},
      cedar_ember:{eligible:true,grants:spent?grants.slice(0,1):grants}});
  });
  const usage = new ProviderUsage(() => readClaudeUsage("2.1.332"));
  const reports:import("@unimux/daemon-protocol").UsageReport[] = [];
  const stop=usage.watch((windows,details)=>reports.push({windows,...details}));
  await usage.refresh();
  const offers=reports.at(-1)!.resets!;
  assert.deepEqual(offers.map(o=>o.label),["Full reset","Opus reset","Fable reset"]);
  assert.match(offers[0]!.description, /5-hour session and weekly/);
  assert.equal(Date.parse(offers[0]!.expiresAt!), Date.UTC(2099, 0, 1));
  assert.match(offers[1]!.description, /only.*Opus.*weekly/i);
  assert.match(offers[2]!.description, /Fable.*weekly/);
  const reset=usage.reset(offers[1]!.id);
  await assert.rejects(usage.reset(offers[0]!.id),/Usage changed/);
  assert.equal(await reset,"reset");
  assert.equal(spent,1);
  assert.deepEqual(reports.at(-1)?.windows.map(w=>w.used),[82,0]);
  assert.equal(reports.at(-1)?.resets?.length,1);
  await assert.rejects(usage.reset(offers[1]!.id),/Usage changed/);
  stop();
});

test("a credit expiry refreshes the balance before the regular poll", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  let reads = 0;
  const usage = new ProviderUsage(async () => {
    reads++;
    return { windows: [{ label: "Session", used: 50 }], offers: [{
      label: "Session reset", description: "Refills your session.", count: 1,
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
  assert.match(codexResetCredits({ availableCount: 1, credits })!.description, /No expiration/);
  assert.match(codexResetCredits({ availableCount: 2, credits })!.description, /Expiration not provided/);
  assert.match(codexResetCredits({ availableCount: 1 })!.description, /Expiration not provided/);
});
