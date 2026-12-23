import { Tooltip } from "../../design/Tooltip";
import { useCallback, useSyncExternalStore } from "react";
import type { SessionTelemetry } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";

export function useSessionTelemetry(sessionId: string | undefined, enabled: boolean) {
  const client = useAgentClient();
  return useSyncExternalStore(
    useCallback(listener => sessionId && enabled ? client.watchTelemetry(sessionId, listener) : () => {}, [client, sessionId, enabled]),
    useCallback(() => sessionId ? client.getTelemetry(sessionId) : undefined, [client, sessionId]),
  );
}

export function ContextMeter({ state }: { state?: SessionTelemetry }) {
  const context = state?.context.value;
  const percent = context ? Math.round(100 * context.used / context.max) : undefined;
  const progress = percent === undefined ? undefined : Math.min(100, percent);
  return <Tooltip tapToToggle touchContent={!context ? "Context usage not yet reported" : undefined}
    content={context && <code>{context.used.toLocaleString()} / {context.max.toLocaleString()}</code>}>
    <span className="agent-context-meter" role="progressbar"
      aria-label="Context window utilization" aria-valuenow={progress}
      aria-valuetext={percent === undefined ? "Not yet reported" : `${percent}%${state?.context.status !== "ready" ? " (last reported)" : ""}`}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="var(--transparent)" strokeWidth="2" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="var(--border)" />
        {progress !== undefined && <circle cx="8" cy="8" r="6" stroke="currentColor" pathLength="100"
          strokeDasharray="100" strokeDashoffset={100 - progress} transform="rotate(-90 8 8)" />}
      </svg>
    </span>
  </Tooltip>;
}
