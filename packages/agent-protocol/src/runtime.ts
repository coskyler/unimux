import type { ChatSettings } from "./settings.js";

/** Current session state, not cumulative usage or a replayed conversation item. */
export type ContextWindow = { used: number; max: number; model?: string; nativeSessionId?: string };
export type McpServer = {
  id: string;
  name: string;
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "unknown";
  actions?: ("reconnect" | "signIn")[];
};
export interface Observation<T> {
  status: "unknown" | "loading" | "ready" | "stale" | "unavailable" | "unsupported";
  value?: T;
  updatedAt?: string;
  error?: string;
}
export interface SessionTelemetry {
  revision: number;
  runtimeId?: string;
  context: Observation<ContextWindow>;
  mcp: Observation<McpServer[]>;
  activeSettings?: ChatSettings;
  /** Native runtime policy only; never a second source of permission authority. */
  permissionSummary?: string;
}
export function contextWindow(used: unknown, max: unknown): ContextWindow | undefined {
  return typeof used === "number" && Number.isFinite(used) && used >= 0 &&
    typeof max === "number" && Number.isFinite(max) && max > 0 ? { used: Math.floor(used), max: Math.floor(max) } : undefined;
}
