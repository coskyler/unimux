import type { HostCatalog } from "@unimux/daemon-protocol";
import RefreshCw from "lucide-react/icons/refresh-cw";
import { useState } from "react";
import { errorText } from "../agentClient/client";
import { useAgentConnection } from "../agentClient/context";
import { HostProvider, useHosts, useHostView } from "../agentClient/HostContext";
import { peerIssue } from "../agentClient/hosts";
import { Button } from "../design/Button";
import { clients } from "./clients";
import { SettingsGroup, SettingsLoading, SettingsRow, SettingsSection } from "./Layout";

function feedback(error?: string, issue?: string) {
  if (error) return <span role="alert">{error}</span>;
  if (issue) return <span role="status">{issue}</span>;
}

export default function HostSettings() {
  return <HostProvider hosts={clients}><Hosts /></HostProvider>;
}

function Hosts() {
  const hosts = useHosts();
  const { catalog, error, sharingError } = useHostView();
  const connection = useAgentConnection();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const connected = connection.phase === "ready";
  const disabled = !connected || !catalog?.available;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setActionError(undefined);
    try { await action(); }
    catch (error) { setActionError(errorText(error)); }
    finally { setBusy(false); }
  }
  const online = catalog?.connection === "connected";
  const pending = !catalog && !error;
  return <>
    <SettingsSection title="This device" action={pending ? <SettingsLoading>Loading hosts…</SettingsLoading> :
      online && <span className="settings-device-name">{catalog.local.name}</span>}>
      <SettingsGroup>
        <SettingsRow field label="Use Tailscale" description={<>
          Discover and connect to your other devices.
          {feedback(actionError ?? error, catalog?.issue)}
          {!catalog?.enabled && feedback(undefined, catalog?.sharingIssue)}
        </>}>
          <input type="checkbox" aria-busy={pending} disabled={disabled} checked={!!catalog?.enabled}
            onChange={event => {
              setActionError(undefined);
              void hosts.setEnabled(event.currentTarget.checked);
            }} />
        </SettingsRow>
        {catalog?.enabled && <Account key={catalog.connection} catalog={catalog} disabled={disabled || busy} run={run} />}
        {online && <SettingsRow field label="Allow remote access" description={<>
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
    {online && <SettingsSection title="Other hosts" action={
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

function Account({ catalog, disabled, run }: {
  catalog: HostCatalog;
  disabled: boolean;
  run(action: () => Promise<void>): Promise<void>;
}) {
  const hosts = useHosts();
  const [opened, setOpened] = useState(false);
  if (catalog.connection === "signIn") {
    const description = opened ? "Finish signing in with your browser." : "Use the same personal account on each device.";
    return <SettingsRow label="Tailscale account" description={description}>
      <Button variant="primary" disabled={disabled} onClick={() => void run(async () => {
        await hosts.signIn();
        setOpened(true);
      })}>{opened ? "Open again" : "Sign in"}</Button>
    </SettingsRow>;
  }
  if (catalog.connection === "connecting") {
    return <SettingsRow label="Tailscale account" description={catalog.issue ? "Connection unavailable." : "Connecting…"}>
      {catalog.issue && <Button variant="ghost" disabled={disabled} onClick={() => void run(hosts.refresh)}>Retry</Button>}
    </SettingsRow>;
  }
  const description = catalog.connection === "approval" ? "Waiting for an admin to approve this device."
    : catalog.connection === "restricted" ? "Sign out and use a personal, untagged device."
    : catalog.account ?? "Signed in";
  return <SettingsRow label="Tailscale account" description={description}>
    <Button variant="ghost" disabled={disabled} onClick={() => void run(() => hosts.signOut())}>Sign out</Button>
  </SettingsRow>;
}
