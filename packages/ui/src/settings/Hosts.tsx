import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { useAgentConnection } from "../agentClient/context";
import { HostProvider, useHosts, useHostView } from "../agentClient/HostContext";
import { peerIssue } from "../agentClient/hosts";
import { Button } from "../design/Button";
import { clients } from "./clients";
import { SettingsGroup, SettingsRow, SettingsSection } from "./Layout";

function feedback(error?: string, issue?: string) {
  if (error) return <span role="alert">{error}</span>;
  if (issue) return <span role="status">{issue}</span>;
}

export function HostSettings() {
  return <HostProvider hosts={clients}><Hosts /></HostProvider>;
}

function Hosts() {
  const hosts = useHosts();
  const { catalog, error, sharingError } = useHostView();
  const connection = useAgentConnection();
  const [busy, setBusy] = useState(false);
  const connected = connection.phase === "ready";
  const disabled = !connected || !catalog?.available;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    try { await action(); }
    finally { setBusy(false); }
  }
  if (!catalog && !error) return <p role="status">Loading hosts…</p>;
  return <>
    <SettingsSection title="This device" action={catalog?.enabled && <span className="settings-device-name">{catalog.local.name}</span>}>
      <SettingsGroup>
        <SettingsRow field label="Use Tailscale" description={<>
          Discover and connect to your other devices.
          {feedback(error, catalog?.issue)}
          {!catalog?.enabled && feedback(undefined, catalog?.sharingIssue)}
        </>}>
          <input type="checkbox" disabled={disabled} checked={!!catalog?.enabled}
            onChange={event => void hosts.setEnabled(event.currentTarget.checked)} />
        </SettingsRow>
        {catalog?.enabled && <SettingsRow field label="Allow remote access" description={<>
          {connected && catalog.listening
            ? "Your other devices can run agents and access files here."
            : "Let your other devices run agents and access files here."}
          {feedback(sharingError, catalog.sharingIssue)}
        </>}>
          <input type="checkbox" disabled={disabled || busy} checked={catalog.sharing}
            onChange={event => { const on = event.currentTarget.checked; void run(() => hosts.setSharing(on)); }} />
        </SettingsRow>}
      </SettingsGroup>
    </SettingsSection>
    {catalog?.enabled && <SettingsSection title="Other hosts" action={
      <Button variant="ghost" size="compact" disabled={disabled || busy} onClick={() => void run(hosts.refresh)}>
        <RefreshCw size={13} aria-hidden="true" />Refresh
      </Button>
    }>
      {catalog.peers.length === 0
        ? <p>No other hosts found. Enable remote access on another device.</p>
        : <SettingsGroup>
          {catalog.peers.map(peer =>
            <SettingsRow key={peer.id} label={peer.name} description={connected && peer.online && peerIssue(peer)}>
              {!connected ? "Unknown" : !peer.online ? "Offline" : peerIssue(peer) ? "Incompatible" : "Online"}
            </SettingsRow>)}
        </SettingsGroup>}
    </SettingsSection>}
  </>;
}
