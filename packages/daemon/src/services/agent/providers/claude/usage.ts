import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { fields, loginFile, quotaJson, quotaWindow } from "../quota-http.js";

async function claudeLogin() {
  const env = process.env;
  if (process.platform === "darwin") {
    // Claude namespaces its Keychain item by the normalized, explicitly configured directory.
    const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
    const suffix = dir ? "-" + createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8) : "";
    const user = env.USER || userInfo().username;
    const account = /^[a-zA-Z0-9._-]+$/.test(user) ? user : "claude-code-user";
    try {
      const { stdout } = await promisify(execFile)("/usr/bin/security",
        ["find-generic-password", "-a", account, "-s", "Claude Code-credentials" + suffix, "-w"], { timeout: 3000 });
      return fields(JSON.parse(stdout));
    } catch { /* Claude also supports a file-backed login on macOS. */ }
  }
  return loginFile(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json"));
}

export async function readClaudeUsage() {
  const env = process.env;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ||
      (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.replace(/\/+$/, "") !== "https://api.anthropic.com") ||
      [env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY].some(v => /^(1|true|yes)$/i.test(v ?? ""))) return undefined;
  const token = env.CLAUDE_CODE_OAUTH_TOKEN || fields((await claudeLogin()).claudeAiOauth).accessToken;
  if (typeof token !== "string" || !token) return undefined;
  const usage = await quotaJson("https://api.anthropic.com/api/oauth/usage", {
    Authorization: "Bearer " + token, "anthropic-beta": "oauth-2025-04-20",
  });
  return claudeQuotaWindows(usage);
}

function claudeBucket(key: string) {
  const model = key.startsWith("seven_day_") ? key.slice(10) : undefined;
  if (!model || !/^[a-zA-Z0-9_-]{1,80}$/.test(model)) return;
  return { id: key, name: model.split(/[_-]/).map(word => word[0]?.toUpperCase() + word.slice(1)).join(" ") };
}

export function claudeQuotaWindows(usage: Record<string, unknown>) {
  const windows = Object.entries(usage).flatMap(([key, raw]) => {
    const bucket = claudeBucket(key);
    const label = key === "five_hour" ? "Session" : key === "seven_day" || bucket ? "Weekly" : undefined;
    const window = fields(raw);
    return label ? quotaWindow(label, window.utilization, window.resets_at, bucket) : [];
  });
  const normalized = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  for (const raw of Array.isArray(usage.limits) ? usage.limits : []) {
    const limit = fields(raw);
    if (limit.kind !== "weekly_scoped") continue;
    const model = fields(fields(limit.scope).model);
    const id = typeof model.id === "string" ? model.id.trim() : "";
    const name = typeof model.display_name === "string" ? model.display_name.trim() : id;
    if (!name) continue;
    const twin = windows.findIndex(w => w.bucket && (w.bucket.id === "seven_day_" + normalized(name) || w.bucket.id === id));
    const previous = twin >= 0 ? windows[twin] : undefined;
    const bucket = {id: previous?.bucket?.id ?? (id ? "model:" + id : "seven_day_" + normalized(name)), name};
    const [window] = quotaWindow("Weekly", limit.percent ?? previous?.used, limit.resets_at ?? previous?.resetsAt, bucket);
    if (!window) continue;
    if (twin >= 0) windows[twin] = window;
    else windows.push(window);
  }
  return windows;
}

export function claudeUsageEvent(info: SDKRateLimitInfo) {
  const key = info.rateLimitType ?? "";
  const bucket = claudeBucket(key);
  const label = key === "five_hour" ? "Session" : key === "seven_day" || bucket ? "Weekly" : undefined;
  return label && typeof info.utilization === "number" ? quotaWindow(label, info.utilization * 100, info.resetsAt, bucket) : [];
}
