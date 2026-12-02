import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Plug } from "lucide-react";
import type { SessionTelemetry, McpServer, Observation } from "@unimux/agent-protocol";
import { useAgentClient } from "../../agentClient/context";
import { errorText } from "../../agentClient/client";
import { Button } from "../../design/Button";
import { above } from "../../design/ChoicePicker";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";

export function useSessionTelemetry(sessionId: string | undefined, enabled: boolean) {
  const client = useAgentClient();
  return useSyncExternalStore(
    useCallback(listener => sessionId && enabled ? client.watchTelemetry(sessionId, listener) : () => {}, [client, sessionId, enabled]),
    useCallback(() => sessionId ? client.getTelemetry(sessionId) : undefined, [client, sessionId]),
  );
}

const statusLabels: Record<McpServer["status"], string> = {
  connected: "Connected", failed: "Disconnected", "needs-auth": "Sign-in required",
  pending: "Connecting", disabled: "Disabled", unknown: "Status unavailable",
};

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

export function TelemetryControls({ sessionId, state, visible, configuredMcp, onError }: {
  sessionId?: string;
  state?: SessionTelemetry;
  visible: boolean;
  configuredMcp?: { name: string; enabled: boolean }[];
  onError(message: string): void;
}) {
  const client = useAgentClient();
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const [pending, setPending] = useState<string>();
  const close = useCallback(() => setAnchor(undefined), []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  const context = state?.context.value;
  const percent = context ? Math.round(100 * context.used / context.max) : undefined;
  const contextTitle = context ? [
    `${context.used.toLocaleString()} / ${context.max.toLocaleString()} context tokens`,
    context.model, state?.context.updatedAt && `Reported ${new Date(state.context.updatedAt).toLocaleString()}`,
    state?.context.status !== "ready" && observationText(state?.context, sessionId),
  ].filter(Boolean).join(" — ") : observationText(state?.context, sessionId);
  const servers = state?.mcp.value ?? [];
  const fresh = !!state?.runtimeId && state.mcp.status === "ready";
  const needsAttention = fresh && servers.some(server => server.status === "needs-auth" || server.status === "failed");

  async function act(server: McpServer, action: "reconnect" | "signIn") {
    if (pending || !sessionId || !state?.runtimeId || !fresh) return;
    setPending(server.id);
    try {
      const result = await client.request("session.mcp.action", { sessionId, runtimeId: state.runtimeId, server: server.id, action });
      if (result.authorizationUrl) await client.openExternalLink(result.authorizationUrl);
    } catch (error) { onError(errorText(error)); }
    finally { setPending(undefined); }
  }

  return <>
    <div className="agent-context-meter" title={contextTitle}>
      {percent !== undefined ? <progress className="usage-progress" max={100} value={Math.min(100, percent)}
        aria-label="Context window utilization" aria-valuetext={`${percent}%${state?.context.status !== "ready" ? " (last reported)" : ""}`}/> :
        <span className="usage-progress" role="progressbar" aria-label="Context window utilization" aria-valuetext="Not yet reported"/>}
      <span>{percent === undefined ? "—" : `${percent}%`}</span>
    </div>
    <Button variant="ghost" className="agent-control agent-mcp-control" aria-label={`MCP servers${needsAttention ? ", attention required" : ""}`}
      aria-expanded={!!anchor} title={needsAttention ? "MCP connection needs attention" : "MCP servers"}
      onClick={event => setAnchor(anchor ? undefined : above(event.currentTarget))}>
      <Plug size={14} aria-hidden="true"/><span className="agent-control-label">MCP</span>
      {needsAttention && <span className="agent-mcp-indicator" aria-hidden="true"/>}
    </Button>
    {anchor && <PopupSurface anchor={anchor} label="MCP servers" onClose={close} className="agent-mcp-popup">
      <div className="choice-group">MCP servers</div>
      {state?.mcp.status !== "ready" && <div className="agent-mcp-message" role="status">{observationText(state?.mcp, sessionId)}</div>}
      {state?.mcp.status === "ready" && !servers.length && <div className="agent-mcp-message">No MCP servers reported.</div>}
      {servers.map(server => <div className="agent-mcp-row" key={server.id}>
        <div className="agent-mcp-name"><span>{server.name}</span><small>{fresh ? statusLabels[server.status] : "Last reported: " + statusLabels[server.status]}</small></div>
        {server.actions?.map(action => <Button key={action} disabled={!!pending || !fresh} onClick={() => void act(server, action)}>
          {action === "signIn" ? "Sign in" : "Reconnect"}
        </Button>)}
      </div>)}
      {!sessionId && configuredMcp?.map(server => <div className="agent-mcp-row" key={server.name}>
        <div className="agent-mcp-name"><span>{server.name}</span><small>{server.enabled ? "Configured; connection not started" : "Disabled"}</small></div>
      </div>)}
    </PopupSurface>}
  </>;
}
