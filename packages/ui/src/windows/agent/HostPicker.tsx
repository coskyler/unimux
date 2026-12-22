import { LOCAL_HOST } from "@unimux/daemon-protocol";
import { Laptop, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { useHostView } from "../../agentClient/HostContext";
import { peerIssue } from "../../agentClient/hosts";
import { Button } from "../../design/Button";
import { ChoicePicker } from "../../design/ChoicePicker";
import { above, type PopupAnchor } from "../../design/PopupMenu";
import { Tooltip } from "../../design/Tooltip";
import type { useAgentChat } from "./useAgentChat";

export function HostPicker({ chat, visible }: { chat: ReturnType<typeof useAgentChat>; visible: boolean }) {
  const { catalog } = useHostView();
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const local = chat.hostId === LOCAL_HOST;
  const peers = catalog?.peers.filter(peer => !peerIssue(peer)) ?? [];
  const show = !local || peers.length > 0;
  const enabled = show && visible && chat.canChangeHost;
  useEffect(() => { if (!enabled) setAnchor(undefined); }, [enabled]);
  if (!show) return null;

  const here = catalog?.local.name ?? "This device";
  const current = catalog?.peers.find(peer => peer.id === chat.hostId);
  const name = local ? here : current?.name ?? "Host " + chat.hostId.slice(0, 8);
  const Icon = local ? Laptop : Server;
  const title = "Host: " + name;
  return <>
    <Tooltip content={title}>
      <Button variant="ghost" size="compact" className="agent-control agent-host"
        aria-label={title} aria-haspopup="dialog" aria-expanded={!!anchor} disabled={!enabled}
        onClick={event => setAnchor(anchor ? undefined : above(event.currentTarget))}>
        <Icon size={14} aria-hidden="true" />
        <span className="agent-control-label">{name}</span>
      </Button>
    </Tooltip>
    {anchor && enabled && <ChoicePicker title="Host" anchor={anchor} selected={[chat.hostId]}
      choices={[
        { id: LOCAL_HOST, name: here, description: "This device", leading: <Laptop size={14} /> },
        ...peers.map(peer => ({ id: peer.id, name: peer.name, leading: <Server size={14} /> })),
      ]} onClose={() => setAnchor(undefined)} onPick={id => {
        setAnchor(undefined);
        if (id === chat.hostId) anchor.element.focus({ preventScroll: true });
        else chat.selectHost(id);
      }} />}
  </>;
}
