import { useCallback, useEffect, useRef, useState } from "react";
import { Plug } from "lucide-react";
import type { ConnectionAction, ConnectionGroup, ProviderConnection } from "@unimux/daemon-protocol";
import { Button, IconButton } from "../../design/Button";
import { Tooltip } from "../../design/Tooltip";
import { above } from "../../design/ChoicePicker";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";
import { useAgentClient } from "../../agentClient/context";
import { errorText } from "../../agentClient/client";

const labels: Record<ProviderConnection["status"], string> = {
  available: "Available", configured: "Configured", connected: "Connected", failed: "Disconnected",
  "needs-auth": "Sign-in required", pending: "Connecting", disabled: "Disabled", unknown: "Status unavailable",
};

interface Scope { sessionId?: string; provider?: string; cwd?: string }

export function Connections({ visible, ready, ...scope }: Scope & { visible: boolean; ready: boolean }) {
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const close = useCallback(() => setAnchor(undefined), []);
  useEffect(() => { if (!visible) close(); }, [visible, close]);
  return <>
    <Tooltip content="Connections">
      <IconButton className="agent-control" aria-label="Connections"
        aria-expanded={!!anchor} onClick={event => setAnchor(anchor ? undefined : above(event.currentTarget))}>
        <Plug size={14} aria-hidden="true"/>
      </IconButton>
    </Tooltip>
    {visible && anchor && <PopupSurface anchor={anchor} label="Connections" onClose={close} className="agent-mcp-popup">
      {ready ? <Inventory {...scope}/> : <LoadingConnections/>}
    </PopupSurface>}
  </>;
}

function LoadingConnections() {
  return <div className="agent-mcp-message" role="status">Loading connections…</div>;
}

function Inventory({ sessionId, provider, cwd }: Scope) {
  const client = useAgentClient();
  const [groups, setGroups] = useState<ConnectionGroup[]>();
  const [error, setError] = useState<string>();
  const [acting, setActing] = useState(false);
  const active = useRef<{handle: string; refresh(): void}>(undefined);
  useEffect(() => {
    let disposed = false;
    let handle: string | undefined;
    let unsubscribe: (() => void) | undefined;
    let reading = false;
    let dirty = false;
    let forceRefresh = false;
    async function refresh(force = false) {
      if (!handle || disposed) return;
      forceRefresh ||= force;
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        do {
          dirty = false;
          const refresh = forceRefresh;
          forceRefresh = false;
          const next = await client.request("connections.read", { handle, refresh });
          if (!disposed) {
            setError(undefined);
            setGroups(previous => next.map(group => group.error
              ? { ...group, rows: previous?.find(g => g.kind === group.kind)?.rows ?? [] } : group));
          }
        } while (dirty && !disposed);
      } catch (e) { if (!disposed) setError(errorText(e)); }
      finally { reading = false; }
    }
    const release = (id: string) => void client.request("connections.close", { handle: id }).catch(() => {});
    async function open() {
      try {
        if (!sessionId && (!provider || !cwd)) throw new Error("Select a provider and folder");
        const result = await client.request("connections.open", sessionId ? { sessionId } : { provider: provider!, cwd: cwd! });
        if (disposed) { release(result.handle); return; }
        handle = result.handle;
        active.current = { handle, refresh: () => void refresh(true) };
        unsubscribe = client.onConnectionsChanged(handle, refresh);
        await refresh(true);
      } catch (e) { if (!disposed) setError(errorText(e)); }
    }
    void open();
    return () => { disposed = true; active.current = undefined; unsubscribe?.(); if (handle) release(handle); };
  }, [client, sessionId, provider, cwd]);

  async function act(id: string, action: ConnectionAction) {
    const inspection = active.current;
    if (!inspection || acting) return;
    setActing(true);
    try {
      const result = await client.request("connections.action", { handle: inspection.handle, connectionId: id, action });
      if (result.authorizationUrl) await client.openExternalLink(result.authorizationUrl);
      inspection.refresh();
    } catch (e) { if (active.current === inspection) setError(errorText(e)); }
    finally { setActing(false); }
  }

  const visibleGroups = groups?.filter(group => group.rows.length > 0 || group.error) ?? [];
  if (!error && !visibleGroups.length) {
    if (!groups || groups.some(group => group.discovery === "discovering")) return <LoadingConnections/>;
    return <div className="agent-mcp-message" role="status">No connections found</div>;
  }
  return <>
    {error && <div className="agent-mcp-message" role="status">{error}</div>}
    {visibleGroups.map(group => <section key={group.kind}>
      <div className="choice-group">{group.kind === "app" ? "Apps" : "MCP servers"}</div>
      {group.error && <div className="agent-mcp-message" role="status">{group.error}</div>}
      {group.rows.map(row => <div className="agent-mcp-row" key={row.id}>
        <div className="agent-mcp-name"><span>{row.name}</span><small>{row.source} · {error || group.error ? "Last reported: " : ""}{labels[row.status]}</small></div>
        {row.actions?.map(action => <Button key={action} disabled={acting || !!error || !!group.error}
          onClick={() => void act(row.id, action)}>{action === "signIn" ? "Sign in" : "Reconnect"}</Button>)}
      </div>)}
    </section>)}
  </>;
}
