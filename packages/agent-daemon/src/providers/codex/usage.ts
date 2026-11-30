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
  const limits = fields(usage.rate_limit);
  const primary = fields(limits.primary_window);
  const secondary = fields(limits.secondary_window);
  return [...codexWindow("Session", primary.used_percent, primary.limit_window_seconds, primary.reset_at),
    ...codexWindow("Weekly", secondary.used_percent, secondary.limit_window_seconds, secondary.reset_at)];
}

function codexWindow(slot: "Session" | "Weekly", used: unknown, seconds: unknown, reset: unknown) {
  if (typeof seconds !== "number") return quotaWindow(slot, used, reset);
  if (seconds <= 0 || (seconds > 86400 && seconds !== 604800)) return [];
  return quotaWindow(seconds === 604800 ? "Weekly" : "Session", used, reset);
}

export function codexUsageEvent(payload: unknown) {
  const limits = fields(fields(payload).rateLimits);
  if (limits.limitId && limits.limitId !== "codex") return [];
  return (["primary", "secondary"] as const).flatMap(slot => {
    const window = fields(limits[slot]);
    return codexWindow(slot === "primary" ? "Session" : "Weekly", window.usedPercent,
      typeof window.windowDurationMins === "number" ? window.windowDurationMins * 60 : undefined, window.resetsAt);
  });
}
