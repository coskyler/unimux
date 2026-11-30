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
  const session = fields(usage.five_hour);
  const weekly = fields(usage.seven_day);
  return [...quotaWindow("Session", session.utilization, session.resets_at),
    ...quotaWindow("Weekly", weekly.utilization, weekly.resets_at)];
}

export function claudeUsageEvent(info: SDKRateLimitInfo) {
  const label = info.rateLimitType === "five_hour" ? "Session" : info.rateLimitType === "seven_day" ? "Weekly" : undefined;
  return label && typeof info.utilization === "number" ? quotaWindow(label, info.utilization * 100, info.resetsAt) : [];
}
