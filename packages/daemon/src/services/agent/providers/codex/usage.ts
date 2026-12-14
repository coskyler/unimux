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
    return [...codexWindow("Session", primary.used_percent, primary.limit_window_seconds, primary.reset_at, bucket),
      ...codexWindow("Weekly", secondary.used_percent, secondary.limit_window_seconds, secondary.reset_at, bucket)];
  }
  return [...windows(usage.rate_limit), ...(Array.isArray(usage.additional_rate_limits) ? usage.additional_rate_limits.flatMap(raw => {
    const limit = fields(raw);
    const id = limit.metered_feature || limit.limit_name;
    if (typeof id !== "string" || !id) return [];
    return windows(limit.rate_limit, { id, name: typeof limit.limit_name === "string" ? limit.limit_name : id });
  }) : [])];
}

function codexWindow(slot: "Session" | "Weekly", used: unknown, seconds: unknown, reset: unknown, bucket?: QuotaWindow["bucket"]) {
  if (typeof seconds !== "number") return quotaWindow(slot, used, reset, bucket);
  if (seconds <= 0 || (seconds > 86400 && seconds !== 604800)) return [];
  return quotaWindow(seconds === 604800 ? "Weekly" : "Session", used, reset, bucket);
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
    return codexWindow(slot === "primary" ? "Session" : "Weekly", window.usedPercent,
      typeof window.windowDurationMins === "number" ? window.windowDurationMins * 60 : undefined, window.resetsAt, bucket);
  });
}

// App Server can return fewer detail rows than available credits.
export function codexResetCredits(value: unknown) {
  const { availableCount: count, credits } = fields(value);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) return;
  const available = Array.isArray(credits) ? credits.map(fields).filter(row => row.status === "available") : [];
  let next = Infinity;
  const now = Date.now();
  for (const { expiresAt } of available) {
    if (typeof expiresAt !== "number") continue;
    const expiry = new Date(expiresAt * 1000).getTime();
    if (expiry > now && expiry < next) next = expiry;
  }
  const expiresAt = Number.isFinite(next) ? new Date(next).toISOString() : undefined;
  const neverExpires = available.length === count && available.every(row => row.expiresAt === null);
  let description = "Refills your current Codex account limits.";
  if (!expiresAt) description += neverExpires ? "\nNo expiration." : "\nExpiration not provided.";
  return { label: "Account reset", description, count, expiresAt };
}
