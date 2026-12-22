import { useCallback, useLayoutEffect, useReducer, useState } from "react";
import { Laptop, Settings as Gear } from "lucide-react";
import type { PeerHost } from "@unimux/daemon-protocol";
import { AgentClientContext, MediaViewerProvider, newAgentSetup, peerIssue, Providers } from "@unimux/ui/chat";
import { Button, IconButton } from "@unimux/ui/design";
import { ChatList } from "./chats/ChatList";
import { ChatPage } from "./chats/ChatPage";
import { Drafts } from "./chats/drafts";
import { MobileHost } from "./network/transport";
import { useNetwork, type Network } from "./network/useNetwork";
import { Settings } from "./Settings";

export function App() {
  const net = useNetwork();
  const [settings, showSettings] = useState(false);
  const open = () => showSettings(true);
  const owner = net.enabled && net.view?.owner;
  return <>
    {owner ? <Hosts key={owner} net={net} owner={owner} settings={open}/>
      : <Connect net={net} settings={open}/>}
    {settings && <Settings net={net} close={() => showSettings(false)}/>}
  </>;
}

function Connect({ net, settings }: { net: Network; settings(): void }) {
  const connected = net.view?.state === "connected";
  const connecting = net.enabled && (!net.view || net.view.state === "connecting") && !net.error;
  return <main className="screen">
    <header className="bar"><h1>Chats</h1><IconButton aria-label="Settings" onClick={settings}><Gear/></IconButton></header>
    <div className="empty">
      <Laptop size={38} strokeWidth={1.5}/>
      <h2>{connected ? "No hosts found" : connecting ? "Connecting…" : "Connect a computer"}</h2>
      <p>{net.error || net.view?.issue || (connected ? "Enable remote access in Unimux on your computer." :
        "Start and resume chats on your computers with Tailscale.")}</p>
      <Button variant="primary" shape="pill" onClick={settings}>{net.enabled ? "Connection settings" : "Set up Tailscale"}</Button>
    </div>
  </main>;
}

function bind(owner: string, peer: PeerHost) {
  return { peer, host: new MobileHost(peer.id, peer.homeDirectory), drafts: new Drafts(owner, peer.id) };
}

function Hosts({ net, owner, settings }: { net: Network; owner: string; settings(): void }) {
  const peers = net.view!.peers;
  const preference = "unimux.mobile.host." + owner;
  const [selection, setSelection] = useState<ReturnType<typeof bind>>();
  const [, changed] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    if (selection || !peers.length) return;
    const prior = localStorage.getItem(preference);
    const peer = peers.find(p => p.id === prior) ?? peers.find(p => !peerIssue(p)) ?? peers[0]!;
    setSelection(bind(owner, peer));
  }, [selection, peers, preference, owner]);
  const active = peers.find(p => p.id === selection?.peer.id);
  useLayoutEffect(() => {
    if (selection) {
      localStorage.setItem(preference, selection.host.id);
      selection.host.update(net.view, active, net.visible);
    }
  }, [selection, active, net.view, net.visible, preference]);
  const back = useCallback(() => { selection?.drafts.leave(); changed(); }, [selection]);
  if (!selection) return <Connect net={net} settings={settings}/>;

  const { drafts, host: { client } } = selection;
  const host = active ?? { ...selection.peer, online: false };
  const choice = {
    host, peers: active ? peers : [host, ...peers],
    select(id: string) {
      const target = peers.find(peer => peer.id === id);
      if (!target || target.id === host.id) return;
      const next = bind(owner, target);
      if (drafts.active) {
        const { state } = drafts.active;
        if (state.mode !== "setup" || state.attachments?.length || state.pending || peerIssue(target)) return;
        next.drafts.open({ ...newAgentSetup(next.host.client, target.homeDirectory), draft: state.draft });
        if (!next.drafts.error) drafts.leave(true);
      } else next.drafts.leave();
      setSelection(next);
    },
  };
  function create() {
    drafts.open(newAgentSetup(client, host.homeDirectory));
    changed();
  }
  function resume(sessionId: string) {
    drafts.open({ mode: "session", sessionId });
    changed();
  }
  return <AgentClientContext key={host.id} value={client}>
    <Providers>
      <MediaViewerProvider>
        <ChatList client={client} choice={choice} drafts={drafts} visible={net.visible && !drafts.active}
          settings={settings} create={create} retry={() => { net.refresh(); client.retry(); }}
          open={({ draft, session }) => {
            if (draft) { drafts.open(draft.state, draft.key); changed(); }
            else if (session) resume(session.id);
          }}/>
        {drafts.active && <ChatPage key={drafts.active.key} choice={choice} drafts={drafts} visible={net.visible}
          create={create} back={back} resume={resume}/>}
      </MediaViewerProvider>
    </Providers>
  </AgentClientContext>;
}
