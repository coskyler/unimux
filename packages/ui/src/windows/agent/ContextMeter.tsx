import { useCallback, useSyncExternalStore } from "react";
import type { SessionTelemetry, Observation } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";

export function useSessionTelemetry(sessionId: string | undefined, enabled: boolean) {
  const client = useAgentClient();
  return useSyncExternalStore(
    useCallback(listener => sessionId && enabled ? client.watchTelemetry(sessionId, listener) : () => {}, [client, sessionId, enabled]),
    useCallback(() => sessionId ? client.getTelemetry(sessionId) : undefined, [client, sessionId]),
  );
}

function observationText(observation: Observation<unknown> | undefined, sessionId?: string) {
  if (!sessionId) return "Available after the first message.";
  if (observation?.error) return observation.error;
  switch (observation?.status) {
    case "loading": return "Loading…";
    case "stale": return "Last reported; awaiting an update.";
    case "unsupported": return "Not supported by this provider.";
    case "unavailable": return "Status is unavailable while disconnected.";
    default: return "Not yet reported by the provider.";
  }
}

export function ContextMeter({ sessionId, state }: { sessionId?: string; state?: SessionTelemetry }) {
  const context = state?.context.value;
  const percent = context ? Math.round(100 * context.used / context.max) : undefined;
  const progress = percent === undefined ? undefined : Math.min(100, percent);
  const contextTitle = context ? [
    `${context.used.toLocaleString()} / ${context.max.toLocaleString()} context tokens (${percent}%)`,
    context.model, state?.context.updatedAt && `Reported ${new Date(state.context.updatedAt).toLocaleString()}`,
    state?.context.status !== "ready" && observationText(state?.context, sessionId),
  ].filter(Boolean).join(" — ") : observationText(state?.context, sessionId);
  return <span className="agent-context-meter" title={contextTitle} role="progressbar"
    aria-label="Context window utilization" aria-valuenow={progress}
    aria-valuetext={percent === undefined ? "Not yet reported" : `${percent}%${state?.context.status !== "ready" ? " (last reported)" : ""}`}>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="var(--transparent)" strokeWidth="2" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="var(--border)" />
      {progress !== undefined && <circle cx="8" cy="8" r="6" stroke="var(--text-muted)" pathLength="100"
        strokeDasharray="100" strokeDashoffset={100 - progress} transform="rotate(-90 8 8)" />}
    </svg>
  </span>;
}
