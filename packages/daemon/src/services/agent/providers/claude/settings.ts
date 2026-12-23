import { Worker } from "node:worker_threads";
import type { EffortLevel, Query, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ChatSettings, ProviderModel } from "@unimux/daemon-protocol";

export const DISCOVERY_TIMEOUT_MS = 12_000;

export async function readClaudeSettings(cwd: string, profile?: NodeJS.ProcessEnv,
  resolve?: (cwd: string) => Promise<ResolvedSettings | undefined>) {
  const result = Promise.withResolvers<ResolvedSettings | undefined>();
  const timer = setTimeout(result.resolve, DISCOVERY_TIMEOUT_MS, undefined);
  let worker: Worker | undefined;
  try {
    if (resolve) void resolve(cwd).then(result.resolve, result.reject);
    else if (profile) {
      // resolveSettings reads process.env and has no environment argument.
      worker = new Worker(new URL("./settings-worker.js", import.meta.url), { env: profile, workerData: cwd });
      worker.once("message", result.resolve);
      worker.once("error", result.reject);
      worker.once("exit", () => result.resolve(undefined));
    } else {
      void import("@anthropic-ai/claude-agent-sdk").then(sdk => sdk.resolveSettings({ cwd })).then(result.resolve, result.reject);
    }
    return await result.promise;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    void worker?.terminate();
  }
}

export type ClaudeFlags = Parameters<Query["applyFlagSettings"]>[0];

export function claudeFlagChanges(previous: ChatSettings, next: ChatSettings, retry: ClaudeFlags = {}): ClaudeFlags {
  const { model, options = {} } = next;
  const { effort, speed, ultracode } = options;
  const flags: ClaudeFlags = {};
  if ((model && model !== previous.model) || "model" in retry) flags.model = !model || model === "default" ? null : model;
  if (effort !== previous.options?.effort || "effortLevel" in retry) flags.effortLevel = !effort || effort === "default" ? null : effort as EffortLevel;
  if (speed !== previous.options?.speed || "fastMode" in retry) flags.fastMode = speed === "fast";
  // Claude can change workflow mode when changing effort. Send the pair together.
  if ("ultracode" in retry) flags.ultracode = ultracode === true;
  else if (typeof ultracode === "boolean" && (ultracode !== previous.options?.ultracode || flags.effortLevel !== undefined)) flags.ultracode = ultracode;
  else if (ultracode === undefined && previous.options?.ultracode === true) flags.ultracode = false;
  return flags;
}

// Claude Code exposes this control before the public Query type does.
// Only return allowlisted observations. The rest can contain private settings.
export interface ClaudeSettingsQuery {
  getSettings?(): Promise<unknown>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function readApplied(query: ClaudeSettingsQuery) {
  const applied = record(record(await query.getSettings?.())?.applied);
  if (!applied || typeof applied.model !== "string" || !applied.model) return;
  return {
    model: applied.model,
    effort: typeof applied.effort === "string" ? applied.effort : undefined,
    ultracode: typeof applied.ultracode === "boolean" ? applied.ultracode : undefined,
    ultracodeAvailable: applied.ultracodeAvailable === true,
  };
}

/** Only ever switch models on the disposable catalog query. */
export async function probeClaudeModel(query: ClaudeSettingsQuery & Partial<Pick<Query, "applyFlagSettings">>,
  model: ProviderModel, signal: AbortSignal, flags: ClaudeFlags = {}) {
  if (signal.aborted || typeof query.getSettings !== "function" || !query.applyFlagSettings) return;
  try {
    await query.applyFlagSettings({ ...flags, model: model.id === "default" ? null : model.id });
    if (signal.aborted) return;
    const applied = await readApplied(query);
    if (applied && !signal.aborted && (applied.model === model.id || applied.model === model.resolvedModel)) return applied;
  } catch {
    // A single unavailable model must not hide the other model rows.
  }
}
