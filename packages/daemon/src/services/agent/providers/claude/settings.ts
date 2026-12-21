import type { EffortLevel, Query } from "@anthropic-ai/claude-agent-sdk";
import type { ChatSettings } from "@unimux/daemon-protocol";

export type ClaudeFlags = Parameters<Query["applyFlagSettings"]>[0];

export function claudeFlagChanges(previous: ChatSettings, next: ChatSettings): ClaudeFlags {
  const { model, options = {} } = next;
  const { effort, speed, ultracode } = options;
  const flags: ClaudeFlags = {};
  if (model && model !== previous.model) flags.model = model === "default" ? null : model;
  if (effort !== previous.options?.effort) flags.effortLevel = !effort || effort === "default" ? null : effort as EffortLevel;
  if (speed !== previous.options?.speed) flags.fastMode = speed === "fast";
  // Claude can change workflow mode when changing effort. Send the pair together.
  if (typeof ultracode === "boolean" && (ultracode !== previous.options?.ultracode || flags.effortLevel !== undefined)) flags.ultracode = ultracode;
  else if (ultracode === undefined && previous.options?.ultracode === true) flags.ultracode = false;
  return flags;
}

// The bundled CLI exposes this control before the public Query type does.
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
export async function discoverUltracode(query: ClaudeSettingsQuery & Partial<Pick<Query, "applyFlagSettings">>,
  rows: readonly { value: string; resolvedModel?: string }[], signal: AbortSignal) {
  const defaults = new Map<string, boolean>();
  if (typeof query.getSettings !== "function" || !query.applyFlagSettings) return defaults;
  for (const row of rows) {
    if (signal.aborted) break;
    try {
      await query.applyFlagSettings({ model: row.value === "default" ? null : row.value });
      const applied = await readApplied(query);
      if (applied?.ultracodeAvailable && (applied.model === row.value || applied.model === row.resolvedModel)) {
        defaults.set(row.value, applied.ultracode ?? false);
      }
    } catch {
      // A single unavailable model must not hide the other model rows.
    }
  }
  return defaults;
}
