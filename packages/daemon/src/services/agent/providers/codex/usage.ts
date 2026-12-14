import type { QuotaWindow } from "@unimux/daemon-protocol";
import { homedir } from "node:os";
import { join } from "node:path";
import { fields, loginFile, quotaJson, quotaWindow } from "../quota-http.js";

export async function readCodexUsage() {
  if (process.env.OPENAI_BASE_URL || process.env.CODEX_API_KEY || process.env.CODEX_ACCESS_TOKEN) return undefined;
  const auth = await loginFile(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"));
  if (auth.auth_mode && auth.auth_mode !== "chatgpt") return undefined;
  const tokens = fields(auth.tokens);
  if (typeof tokens.access_token !== "string" || !tokens.access_token) return undefined;
  const usage = await quotaJson("https://chatgpt.com/backend-api/wham/usage", {
    Authorization: "Bearer " + tokens.access_token,
    ...(typeof tokens.account_id === "string" && { "ChatGPT-Account-Id": tokens.account_id }),
  });
  return codexQuotaWindows(usage);
}

export function codexQuotaWindows(usage: Record<string, unknown>) {
  function windows(raw: unknown, bucket?: QuotaWindow["bucket"]) {
    const limits = fields(raw);
    const primary = fields(limits.primary_window);
    const secondary = fields(limits.secondary_window);
    return [...codexWindow("primary", primary.used_percent, primary.limit_window_seconds, primary.reset_at, bucket),
      ...codexWindow("secondary", secondary.used_percent, secondary.limit_window_seconds, secondary.reset_at, bucket)];
  }
  return [...windows(usage.rate_limit), ...(Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits.flatMap(raw => {
    const limit = fields(raw);
    const id = limit.metered_feature || limit.limit_name;
    if (typeof id !== "string" || !id) return [];
    return windows(limit.rate_limit, { id, name: typeof limit.limit_name === "string" ? limit.limit_name : id });
  }) : [])];
}

function codexWindow(id: "primary" | "secondary", used: unknown, seconds: unknown, reset: unknown, bucket?: QuotaWindow["bucket"]) {
  const duration = seconds ?? (id === "primary" ? 18000 : 604800);
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) return [];
  return quotaWindow({ id, order: id === "primary" ? 0 : 1, ...codexPeriod(duration) }, used, reset, bucket);
}

function codexPeriod(seconds: number) {
  if (seconds === 18000) return { label: "Session", shortLabel: "sess" };
  if (seconds === 86400) return { label: "Daily", shortLabel: "day" };
  if (seconds === 604800) return { label: "Weekly", shortLabel: "wk" };
  const [unit, size] = seconds % 86400 === 0 ? ["day", 86400] :
    seconds % 3600 === 0 ? ["hour", 3600] : seconds % 60 === 0 ? ["minute", 60] : ["second", 1];
  const count = seconds / size;
  return { label: count + " " + unit + (count === 1 ? "" : "s"), shortLabel: count + unit[0]! };
}

export function codexUsageEvent(payload: unknown) {
  const limits = fields(fields(payload).rateLimits);
  return appServerWindows(limits, limits.limitId);
}

export function codexUsageSnapshot(payload: unknown) {
  const buckets = Object.entries(fields(fields(payload).rateLimitsByLimitId));
  if (!buckets.length) return codexUsageEvent(payload);
  return buckets.flatMap(([id, value]) => appServerWindows(fields(value), id));
}

function appServerWindows(limits: Record<string, unknown>, id: unknown) {
  const bucket = typeof id === "string" && id !== "codex" ? { id, name: typeof limits.limitName === "string" ? limits.limitName : id } : undefined;
  return (["primary", "secondary"] as const).flatMap(slot => {
    const window = fields(limits[slot]);
    return codexWindow(slot, window.usedPercent,
      typeof window.windowDurationMins === "number" ? window.windowDurationMins * 60 : undefined, window.resetsAt, bucket);
  });
}

// Only split a balance by expiry when App Server identifies every credit we can select.
export function codexResetCredits(value: unknown) {
  const { availableCount: count, credits } = fields(value);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
  if (!count) return [];
  const rows = Array.isArray(credits) ? credits.map(fields).filter(row => row.status === "available") : [];
  const now = Date.now();
  const account = { label: "Account reset", description: "Refills your Codex account limits." };
  const unknown = { label: "Usage reset", description: "Codex didn’t specify which limits this resets." };
  const available = rows.map(row => {
    const date = typeof row.expiresAt === "number" ? new Date(row.expiresAt * 1000) : undefined;
    const supported = row.resetType == null || row.resetType === "codexRateLimits";
    const fallback = supported ? account : unknown;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const description = typeof row.description === "string" ? row.description.trim() : "";
    return {
      label: title || fallback.label,
      description: description || fallback.description,
      creditId: typeof row.id === "string" && row.id ? row.id : undefined,
      expiresAt: row.expiresAt === null ? null : date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
      supported,
    };
  });
  if (available.length === count && (count === 1 || available.every(row => row.creditId))) {
    return available.map(row => ({ ...row, count: 1 }));
  }
  const dates = available.flatMap(row => row.expiresAt && Date.parse(row.expiresAt) > now ? [row.expiresAt] : []);
  const noExpiry = available.length === count && available.every(row => row.expiresAt === null);
  const expiresAt = noExpiry ? null : dates.sort()[0];
  const supported = available.every(row => row.supported);
  return [{
    ...(supported ? account : unknown),
    count, creditId: undefined, expiresAt, supported,
    ...(expiresAt && count > 1 && { earliestOnly: true as const }),
  }];
}
