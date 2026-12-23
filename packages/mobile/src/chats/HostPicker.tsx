import { useState } from "react";
import type { PeerHost } from "@unimux/daemon-protocol";
import { ChevronDown, Laptop } from "lucide-react";
import { peerIssue } from "@unimux/ui/chat";
import { Button, ChoicePicker, Tooltip } from "@unimux/ui/design";

export type HostChoice = {
  host: PeerHost;
  peers: PeerHost[];
  select(id: string): void;
};

export function HostPicker({ host, peers, select, compact, locked }: HostChoice & {
  compact?: boolean;
  locked?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLElement>();
  const choices = compact ? peers.filter(peer => peer.id === host.id || !peerIssue(peer)) : peers;
  if (choices.length <= 1) return compact ? null : <div className="current-host"><Laptop size={17}/><span>{host.name}</span></div>;
  const label = "Host: " + host.name;
  return <>
    <Tooltip content={label}>
      <Button variant="ghost" className={compact ? "agent-control host-control" : "current-host"}
        aria-label={label} aria-haspopup="dialog" aria-expanded={!!anchor} disabled={locked}
        onClick={e => setAnchor(anchor ? undefined : e.currentTarget)}>
        {/* Trim the laptop's extra whitespace inside the shared composer icon box. */}
        {compact ? <Laptop viewBox="1 2 22 22"/> : <><Laptop size={17}/><span>{host.name}</span><ChevronDown size={15}/></>}
      </Button>
    </Tooltip>
    {anchor && !locked && <ChoicePicker title="Host" anchor={{ element: anchor, placement: compact ? "above" : "below" }}
      selected={[host.id]} choices={choices.map(peer => ({
        id: peer.id, name: peer.name + (peerIssue(peer) ? (peer.online ? " · Update required" : " · Offline") : ""),
        leading: <Laptop size={17}/>,
      }))} onPick={id => { setAnchor(undefined); if (id !== host.id) select(id); }}
      onClose={() => setAnchor(undefined)}/>}
  </>;
}
