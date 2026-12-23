import { useCallback, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Laptop, Settings as Gear } from "lucide-react";
import { hostIdentity, type PeerHost } from "@unimux/daemon-protocol";
import { AgentClientContext, MediaViewerProvider, newAgentSetup, peerIssue, Providers } from "@unimux/ui/chat";
import { Button, IconButton } from "@unimux/ui/design";
import { ChatList } from "./chats/ChatList";
import { ChatPage } from "./chats/ChatPage";
import { RefreshableList } from "./chats/RefreshableList";
import { Drafts } from "./chats/drafts";
import { MobileHost } from "./network/transport";
import { useNetwork, type Network } from "./network/useNetwork";
import { Settings } from "./Settings";
import { activeEditor } from "./native";

export function App() {
  const net = useNetwork();
  const [settings, showSettings] = useState(false);
  const open = () => showSettings(true);
  const close = useCallback(() => showSettings(false), []);
  const owner = net.enabled && (net.view?.state === "connected" || net.view?.state === "connecting") && net.view.owner;
  return <>
    {owner ? <Hosts key={owner} net={net} owner={owner} settings={open}/>
      : <Connect net={net} settings={open}/>}
    {settings && <Settings net={net} close={close}/>}
  </>;
}

function Connect({ net, settings }: { net: Network; settings(): void }) {
  const connected = net.view?.state === "connected";
  const connecting = net.enabled && (!net.view || net.view.state === "connecting") && !net.error;
  return <main className="screen">
    <header className="bar"><h1>unimux</h1><IconButton aria-label="Settings" onClick={settings}><Gear/></IconButton></header>
    <RefreshableList label="Hosts" enabled={net.visible && net.enabled} refresh={net.refresh}>
      <div className="empty">
        <Laptop size={38} strokeWidth={1.5}/>
        <h2>{connected ? "No hosts found" : connecting ? "Connecting…" : "Connect a computer"}</h2>
        <p>{net.error || net.view?.issue || (connected ? "Enable remote access in Unimux on your computer." :
          "Start and resume chats on your computers with Tailscale.")}</p>
        <Button variant="primary" shape="pill" onClick={settings}>{net.enabled ? "Connection settings" : "Set up Tailscale"}</Button>
      </div>
    </RefreshableList>
  </main>;
}

// Each enrollment keeps unsaved edits across host switches. Connections
// still belong exclusively to the selected host and its live advertisement.
function hostBindings(owner: string, recover: Network["recover"]) {
  const records = new Map<string, Drafts>();
  return (peer: PeerHost) => {
    let drafts = records.get(peer.id);
    if (!drafts) {
      drafts = new Drafts(owner, peer.id);
      records.set(peer.id, drafts);
    }
    return { peer, host: new MobileHost(peer.id, peer.homeDirectory, recover), drafts };
  };
}

// A previous advertisement can label an offline draft. Only the live
// directory below can authorize a connection, even to the same host ID.
function restore(bind: ReturnType<typeof hostBindings>, preference: string, peers: PeerHost[]) {
  try {
    const { name, ...value } = JSON.parse(localStorage.getItem(preference) ?? "{}");
    const identity = hostIdentity.safeParse(value);
    if (identity.success && typeof name === "string") {
      const current = peers.find(peer => peer.id === identity.data.id);
      const previous = bind(current ?? { ...identity.data, name, online: false });
      if (current || previous.drafts.active || previous.drafts.list().length) return previous;
    }
  } catch { /* Invalid host preferences carry no authority. */ }
  const first = peers.find(p => !peerIssue(p)) ?? peers[0];
  return first && bind(first);
}

function Hosts({ net, owner, settings }: { net: Network; owner: string; settings(): void }) {
  const peers = net.view!.peers;
  const preference = "unimux.mobile.host." + owner;
  const [bind] = useState(() => hostBindings(owner, net.recover));
  const [focusDraft, setFocusDraft] = useState(true);
  const [selection, setSelection] = useState(() => restore(bind, preference, peers));
  const list = useRef<HTMLElement>(null);
  const [, changed] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    if (!selection && peers.length) setSelection(restore(bind, preference, peers));
  }, [selection, peers, preference, bind]);
  useLayoutEffect(() => () => selection?.host.pause(), [selection]);
  const active = peers.find(p => p.id === selection?.peer.id);
  useLayoutEffect(() => {
    selection?.host.update(net.view, active, net.visible);
    if (!active) return;
    const { id, name, version, homeDirectory } = active;
    const value = JSON.stringify({ id, name, version, homeDirectory });
    try {
      if (localStorage.getItem(preference) !== value) localStorage.setItem(preference, value);
    } catch { /* Draft persistence reports its own errors before sending. */ }
  }, [selection, active, net.view, net.visible, preference]);
  const back = useCallback(() => {
    selection?.drafts.leave();
    setFocusDraft(true);
    changed();
  }, [selection]);
  const refresh = useCallback(async () => {
    net.refresh();
    await selection?.host.refresh();
  }, [net.refresh, selection]);
  if (!selection) return <Connect net={net} settings={settings}/>;

  const { drafts, host: { client } } = selection;
  const host = active ?? { ...selection.peer, online: false };
  const choice = {
    host, peers: active ? peers : [host, ...peers],
    select(id: string) {
      const target = peers.find(peer => peer.id === id);
      if (!target || target.id === host.id) return;
      const next = bind(target);
      if (drafts.active) {
        const { state } = drafts.active;
        if (state.mode !== "setup" || state.attachments?.length || state.pending || peerIssue(target)) return;
        setFocusDraft(!!activeEditor());
        next.drafts.open({ ...newAgentSetup(next.host.client, target.homeDirectory), draft: state.draft });
        if (!next.drafts.error) drafts.leave(true);
      } else next.drafts.leave();
      setSelection(next);
    },
  };
  function create() {
    setFocusDraft(true);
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
        <ChatList ref={list} choice={choice} drafts={drafts} visible={net.visible && !drafts.active}
          settings={settings} create={create} refresh={refresh}
          open={({ draft, session }) => {
            if (draft) { drafts.open(draft.state, draft.key); changed(); }
            else if (session) resume(session.id);
          }}/>
        {drafts.active && <ChatPage key={drafts.active.key} focusDraft={focusDraft} list={list} choice={choice} drafts={drafts} visible={net.visible}
          create={create} back={back} resume={resume}/>}
      </MediaViewerProvider>
    </Providers>
  </AgentClientContext>;
}
