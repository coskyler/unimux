import type { ChatSettings } from "./settings.js";

/** Current session state, not cumulative usage or a replayed conversation item. */
export type ContextWindow = { used: number; max: number; model?: string; nativeSessionId?: string };
export interface Observation<T> {
  status: "unknown" | "loading" | "ready" | "stale" | "unavailable" | "unsupported";
  value?: T;
  updatedAt?: string;
  error?: string;
}
export interface SessionTelemetry {
  revision: number;
  context: Observation<ContextWindow>;
  /** Active turn request including live edits. The session owns future settings. */
  requestedSettings?: ChatSettings;
  /** Only fields observed on the attached native runtime. Omission means unknown. */
  appliedSettings?: ChatSettings;
  /** Native runtime policy only; never a second source of permission authority. */
  permissionSummary?: string;
}
export function contextWindow(used: unknown, max: unknown): ContextWindow | undefined {
  return typeof used === "number" && Number.isFinite(used) && used >= 0 &&
    typeof max === "number" && Number.isFinite(max) && max > 0 ? { used: Math.floor(used), max: Math.floor(max) } : undefined;
}
