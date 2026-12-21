import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { QuotaWindow, ResetOutcome } from "@unimux/daemon-protocol";
import type { ResetOffer, UsageObservation, UsageRead } from "../types.js";
import { fields, loginFile, QuotaAuth, quotaJson, QuotaRetry, quotaWindow } from "../quota-http.js";

async function claudeLogin(env: NodeJS.ProcessEnv) {
  if (process.platform === "darwin") {
    // Claude namespaces its Keychain item by the normalized, explicitly configured directory.
    const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
    const suffix = dir ? "-" + createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8) : "";
    const user = env.USER || userInfo().username;
    const account = /^[a-zA-Z0-9._-]+$/.test(user) ? user : "claude-code-user";
    try {
      const { stdout } = await promisify(execFile)(
        "/usr/bin/security",
        ["find-generic-password", "-a", account, "-s", "Claude Code-credentials" + suffix, "-w"],
        { timeout: 3000 },
      );
      return fields(JSON.parse(stdout));
    } catch {
      /* Claude also supports a file-backed login on macOS. */
    }
  }
  return loginFile(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json"));
}

function usesExternalAccount(env: NodeJS.ProcessEnv) {
  return !!(
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.replace(/\/+$/, "") !== "https://api.anthropic.com") ||
    [env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY].some((v) =>
      /^(1|true|yes)$/i.test(v ?? ""),
    )
  );
}

async function claudeToken(env: NodeJS.ProcessEnv) {
  if (usesExternalAccount(env)) return;
  const token = env.CLAUDE_CODE_OAUTH_TOKEN || fields((await claudeLogin(env)).claudeAiOauth).accessToken;
  if (typeof token !== "string" || !token) return undefined;
  return token;
}

async function organization(env: NodeJS.ProcessEnv) {
  const config = await loginFile(join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json"));
  const id = fields(config.oauthAccount).organizationUuid;
  return typeof id === "string" && /^[a-z0-9-]+$/i.test(id) ? id : undefined;
}

interface UsageOptions {
  env?: NodeJS.ProcessEnv;
  version?: () => Promise<string | undefined>;
  verify?: () => Promise<void>;
  native?: () => Promise<unknown>;
}

export async function readClaudeUsage({ env = process.env, version, verify, native }: UsageOptions = {}): Promise<UsageRead> {
  if (usesExternalAccount(env)) return;
  const response = fields(await native?.());
  if (response.rate_limits_available === false) return;
  const limits = fields(response.rate_limits);
  const windows = response.rate_limits_available === true ? claudeQuotaWindows(limits) : [];
  const program = fields(limits.cedar_ember);
  if (windows.length) {
    if (limits.cedar_ember === null) return windows;
    if (Array.isArray(program.grants) && !program.grants.length)
      return program.eligible === true ? { windows, offers: [] } : windows;
  }

  // The SDK cannot redeem grants. Bind offers to the same account credentials
  // that returned them, including when an older SDK omits reset metadata.
  await verify?.();
  const token = await claudeToken(env);
  if (!token) return windows.length ? windows : undefined;
  try {
    const result = await readAccountUsage(token, env, await version?.(), verify);
    if (!windows.length) return result;
    return Array.isArray(result) ? windows : { windows, offers: result.offers };
  } catch (error) {
    if (!windows.length || error instanceof QuotaRetry || error instanceof QuotaAuth) throw error;
    return windows;
  }
}

async function readAccountUsage(token: string, env: NodeJS.ProcessEnv, version?: string, verify?: () => Promise<void>) {
  // Claude selects reset availability by client surface. Identify the configured CLI and host on both requests.
  const headers = {
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": version ? `claude-cli/${version} (external, cli) Unimux` : "Unimux",
  };
  const usage = await quotaJson("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", {
    ...headers, Authorization: "Bearer " + token,
  });
  const windows = claudeQuotaWindows(usage);
  const program = fields(usage.cedar_ember);
  if (!Array.isArray(program.grants)) return windows;
  const org = await organization(env);
  const identity = createHash("sha256").update(token).digest("hex");
  const offers: ResetOffer[] = [];
  const now = Date.now();
  const cooldown = futureTime(program.cooldown_until, now);
  let complete = program.eligible === true;
  for (const raw of program.grants) {
    const grant = fields(raw);
    const { id, resets_left: count } = grant;
    if (count === 0) continue;
    const reset = claudeReset(grant, windows);
    const expiresAt = typeof grant.ends_at === "string" ? grant.ends_at : undefined;
    if (
      !reset || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 ||
      (grant.ends_at != null && (!expiresAt || !Number.isFinite(Date.parse(expiresAt))))
    ) {
      complete = false;
      continue;
    }
    if (expiresAt && Date.parse(expiresAt) <= now) continue;
    const details = { ...reset, count, expiresAt };
    const start = futureTime(grant.starts_at, now);
    const availableAt = Math.max(start, cooldown);
    if (grant.paused) offers.push({ ...details, blockedReason: "Paused by Claude" });
    else if (availableAt) offers.push({
      ...details, blockedReason: start > cooldown ? "Available from" : "Cooldown ends",
      availableAt: new Date(availableAt).toISOString(),
    });
    else if (program.eligible !== true || typeof id !== "string" || !/^[a-z0-9_-]{1,40}$/.test(id))
      offers.push({ ...details, blockedReason: "Currently unavailable in Claude" });
    else if (grant.usable_now !== true)
      offers.push({
        ...details, blockedReason: grant.use_requires_limit && !program.at_limit
          ? "Available when you reach the limit" : "Currently unavailable in Claude",
      });
    else if (!org) offers.push({ ...details, blockedReason: "Couldn’t verify your Claude account" });
    else {
      const offer: ResetOffer = { ...details, redeem };
      if (id === program.next_grant_id) offers.unshift(offer);
      else offers.push(offer);
    }

    async function redeem(requestId: string): Promise<ResetOutcome> {
      await verify?.();
      const current = await claudeToken(env);
      if (
        !current ||
        createHash("sha256").update(current).digest("hex") !== identity ||
        (await organization(env)) !== org
      )
        throw new Error("Account changed");
      const response = await fetch("https://api.anthropic.com/api/organizations/" + org + "/reset_rate_limits", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
          Authorization: "Bearer " + current,
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ program: "cedar_ember", grant_id: id, request_id: requestId }),
      });
      if (response.ok) {
        switch (fields(await response.json()).result) {
          case "reset":
            return "reset";
          case "not_limited":
            return "nothingToReset";
          case "already_used":
            return "alreadyRedeemed";
          case "ineligible":
            return "noCredit";
        }
      }
      throw new Error("Unconfirmed reset");
    }
  }
  return complete || offers.length ? { windows, offers } : windows;
}

function futureTime(value: unknown, now: number) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return time > now ? time : 0;
}

function claudeReset(grant: Record<string, unknown>, windows: QuotaWindow[]) {
  function reset(groupKey: string, name: string, description: string) {
    return { groupKey, label: name + " reset", description };
  }

  const clears = Array.isArray(grant.clears) ? grant.clears : [];
  const session = clears.includes("five_hour");
  const weekly = clears.includes("seven_day");
  const restoresWeekly = grant.gives_back_weekly === true;
  const models = clears.filter(key => typeof key === "string" && key.startsWith("seven_day_"));
  if (clears.some(key => key !== "five_hour" && key !== "seven_day" && !models.includes(key))) return;
  // A grant typed "full" can restore only one share of the weekly allowance.
  if (restoresWeekly || models.length) {
    if (models.length > 1 || weekly) return;
    const key = models[0];
    if (!key || key === "seven_day_overage_included") {
      if (!restoresWeekly) return;
      // Grants without a named limit need not be interchangeable.
      return reset(JSON.stringify(["share", session, grant.id]), "Weekly share",
        session ? "Refills your session and restores a share of your weekly limit." : "Restores a share of your weekly limit.");
    }
    const model = windows.find(w => w.bucket?.id === key)?.bucket?.name ?? claudeBucket(key)?.name;
    if (!model) return;
    let description = session ? `Refills your session and ${model} limits.` : `Refills your ${model} limit.`;
    if (restoresWeekly) description += ` Restores ${model}’s share of your weekly limit.`;
    else if (!session) description = `Refills only your ${model} weekly limit.`;
    return reset(JSON.stringify([key, session, restoresWeekly]), model, description);
  }
  const kind = clears.length ? (session && weekly ? "full" : session ? "session" : "weekly") : grant.type;
  switch (kind) {
    case "full": return reset("full", "Full", "Refills your session and weekly limits.");
    case "session": return reset("session", "Session", "Refills only your session limit.");
    case "weekly": return reset("weekly", "Weekly", "Refills only your weekly limit.");
  }
}

function claudeBucket(key: string) {
  const model = key.startsWith("seven_day_") ? key.slice(10) : undefined;
  if (!model || !/^[a-zA-Z0-9_-]{1,80}$/.test(model)) return;
  return {
    id: key,
    name: model
      .split(/[_-]/)
      .map((word) => word[0]?.toUpperCase() + word.slice(1))
      .join(" "),
  };
}

const session = { id: "five_hour", label: "Session", shortLabel: "sess", order: 0 };
const weekly = { id: "seven_day", label: "Weekly", shortLabel: "wk", order: 1 };

function claudePeriod(key: string, bucket: ReturnType<typeof claudeBucket>) {
  return key === "five_hour" ? session : key === "seven_day" || bucket ? weekly : undefined;
}

export function claudeQuotaWindows(usage: Record<string, unknown>) {
  const windows = Object.entries(usage).flatMap(([key, raw]) => {
    const bucket = claudeBucket(key);
    const period = claudePeriod(key, bucket);
    const window = fields(raw);
    return period ? quotaWindow(period, window.utilization, window.resets_at, bucket) : [];
  });
  function merge(period: typeof weekly, used: unknown, reset: unknown, bucket?: { id: string; name: string }) {
    const index = windows.findIndex(w => w.id === period.id && w.bucket?.id === bucket?.id);
    const previous = windows[index];
    const [window] = quotaWindow(period, used ?? previous?.used, reset ?? previous?.resetsAt, bucket);
    if (!window) return;
    if (previous) windows[index] = window;
    else windows.push(window);
  }
  function scoped(raw: unknown, kind: "model" | "surface", used: unknown, reset: unknown) {
    const scope = fields(raw);
    const id = typeof scope.id === "string" ? scope.id.trim() : "";
    const name = (typeof scope.display_name === "string" && scope.display_name.trim()) || id;
    if (!name) return;
    const key = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "") || name;
    if (kind === "surface") return merge(weekly, used, reset, { id: "surface:" + (id || key), name });
    // Retain the same ID when the SDK and live limit events identify the same model.
    const known = windows.find(w => w.bucket && (w.bucket.id === "seven_day_" + key || w.bucket.id === id))?.bucket;
    merge(weekly, used, reset, { id: known?.id ?? (id ? "model:" + id : "seven_day_" + key), name });
  }
  for (const raw of Array.isArray(usage.model_scoped) ? usage.model_scoped : []) {
    const row = fields(raw);
    scoped(row, "model", row.utilization, row.resets_at);
  }
  for (const raw of Array.isArray(usage.limits) ? usage.limits : []) {
    const row = fields(raw);
    if (row.kind === "session") merge(session, row.percent, row.resets_at);
    else if (row.kind === "weekly_all") merge(weekly, row.percent, row.resets_at);
    else if (row.kind === "weekly_scoped") {
      const scope = fields(row.scope);
      scoped(scope.model ?? scope.surface, scope.model == null ? "surface" : "model", row.percent, row.resets_at);
    }
  }
  return windows;
}

export function claudeUsageEvent(info: SDKRateLimitInfo): UsageObservation | undefined {
  const key = info.rateLimitType ?? "";
  const bucket = claudeBucket(key);
  const period = claudePeriod(key, bucket);
  if (period && typeof info.utilization === "number") {
    const windows = quotaWindow(period, info.utilization * 100, info.resetsAt, bucket);
    if (windows.length) return { type: "update", windows };
  }
  if (info.status === "rejected") return { type: "refresh" };
}
