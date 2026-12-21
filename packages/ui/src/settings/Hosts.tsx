import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { useAgentConnection } from "../agentClient/context";
import { useHosts, useHostView } from "../agentClient/HostContext";
import { peerIssue } from "../agentClient/hosts";
import { Button } from "../design/Button";
import { SettingsGroup, SettingsRow, SettingsSection } from "./Layout";

export function Hosts() {
  const hosts = useHosts();
  const { catalog, error } = useHostView();
  const connection = useAgentConnection();
  const [busy, setBusy] = useState(false);
  const connected = connection.phase === "ready";
  const disabled = !connected || !catalog?.available;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  }
  return <>
    <SettingsSection title="This device">
      <SettingsGroup>
        <SettingsRow field label="Use Tailscale" description="Discover and connect to other devices on your personal Tailscale account.">
          <input type="checkbox" disabled={disabled} checked={!!catalog?.enabled}
            onChange={event => void hosts.setEnabled(event.currentTarget.checked)} />
        </SettingsRow>
        <SettingsRow field label="Allow remote access"
          description="When Tailscale is on, let your devices run agents and access files here. The installed app starts the daemon at login while sharing.">
          <input type="checkbox" disabled={disabled || busy} checked={!!catalog?.sharing}
            onChange={event => { const on = event.currentTarget.checked; void run(() => hosts.setSharing(on)); }} />
        </SettingsRow>
        {catalog?.enabled && <SettingsRow label={catalog.local.name}>
          {!connected ? "Disconnected" : catalog.listening ? "Sharing" : "Local only"}
        </SettingsRow>}
      </SettingsGroup>
      {error && <p role="alert">{error}</p>}
      {catalog?.issue && <p role="status">{catalog.issue}</p>}
    </SettingsSection>
    {catalog?.enabled && <SettingsSection title="Other hosts">
      <SettingsGroup>
        <SettingsRow label="Unimux discovers hosts automatically over Tailscale.">
          <Button size="compact" disabled={disabled || busy} onClick={() => void run(hosts.refresh)}>
            <RefreshCw size={13} aria-hidden="true" />Refresh
          </Button>
        </SettingsRow>
        {catalog.peers.map(peer =>
          <SettingsRow key={peer.id} label={peer.name} description={connected && peer.online && peerIssue(peer)}>
            {!connected ? "Unknown" : !peer.online ? "Offline" : peerIssue(peer) ? "Incompatible" : "Online"}
          </SettingsRow>)}
      </SettingsGroup>
      {catalog.peers.length === 0 && <p>No other hosts found. Start Unimux on another device and allow remote access there.</p>}
    </SettingsSection>}
  </>;
}
