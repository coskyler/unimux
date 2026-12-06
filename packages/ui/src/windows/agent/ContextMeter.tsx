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
  const contextTitle = context ? [
    `${context.used.toLocaleString()} / ${context.max.toLocaleString()} context tokens`,
    context.model, state?.context.updatedAt && `Reported ${new Date(state.context.updatedAt).toLocaleString()}`,
    state?.context.status !== "ready" && observationText(state?.context, sessionId),
  ].filter(Boolean).join(" — ") : observationText(state?.context, sessionId);
  return <>
    <div className="agent-context-meter" title={contextTitle}>
      {percent !== undefined ? <progress className="usage-progress" max={100} value={Math.min(100, percent)}
        aria-label="Context window utilization" aria-valuetext={`${percent}%${state?.context.status !== "ready" ? " (last reported)" : ""}`}/> :
        <span className="usage-progress" role="progressbar" aria-label="Context window utilization" aria-valuetext="Not yet reported"/>}
      <span>{percent === undefined ? "—" : `${percent}%`}</span>
    </div>
  </>;
}
