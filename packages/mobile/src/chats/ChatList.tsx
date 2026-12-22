import { type Ref, useMemo, useRef, useState } from "react";
import { Search, Settings, SquarePen, X } from "lucide-react";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { SessionRow, sessionTitle, useAgentConnection, useSessionList } from "@unimux/ui/chat";
import { Button, IconButton, Input } from "@unimux/ui/design";
import { RefreshableList } from "./RefreshableList";
import { HostPicker, type HostChoice } from "./HostPicker";
import { type Draft, type Drafts, sessionId } from "./drafts";

const pageSize = 100;

type Row = { draft?: Draft; session?: SessionSummary; key: string; title: string; cwd?: string };

function rows(sessions: SessionSummary[], drafts: Drafts) {
  const entries = drafts.list();
  const bySession = new Map(entries.map(draft => [sessionId(draft.state), draft]));
  const pending = new Set(entries);
  const saved: Row[] = sessions.map(session => {
    const draft = bySession.get(session.id);
    if (draft) pending.delete(draft);
    return { key: "session." + session.id, title: sessionTitle(session), cwd: session.cwd, session, draft };
  });
  const unsent: Row[] = Array.from(pending, draft => ({
    key: draft.key, draft, cwd: draft.state.mode === "setup" ? draft.state.cwd : undefined,
    title: draft.state.draft || draft.state.pending?.text || draft.state.attachments?.[0]?.name || "Unsent draft",
  }));
  return [...unsent, ...saved];
}

export function ChatList({ ref, choice, drafts, visible, open, settings, create, retry }: {
  ref: Ref<HTMLElement>;
  choice: HostChoice; drafts: Drafts; visible: boolean;
  open(row: Row): void; settings(): void; create(): void; retry(): void;
}) {
  const connection = useAgentConnection();
  const ready = connection.phase === "ready";
  const { sessions, error, refresh } = useSessionList({ enabled: visible && ready, poll: true });
  const [query, setQuery] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const [limit, setLimit] = useState(pageSize);
  const items = useMemo(() => rows(sessions ?? [], drafts), [drafts, sessions, visible]);
  const term = query?.trim().toLowerCase();
  const filtered = term ? items.filter(row =>
    [row.title, row.cwd, row.session?.model, row.draft?.state.draft].some(text => text?.toLowerCase().includes(term))) : items;
  const issue = ready ? error : connection.error;
  const today = new Date().toDateString();
  function cancelSearch() {
    setQuery(undefined);
    requestAnimationFrame(() => search.current?.focus({ preventScroll: true }));
  }
  return <main ref={ref} className="screen chat-list" inert={!visible} aria-hidden={!visible}>
    <header className="bar">
      {query === undefined ? <>
        <h1>unimux</h1>
        <IconButton ref={search} aria-label="Search chats" onClick={() => setQuery("")}><Search/></IconButton>
        <IconButton aria-label="Settings" onClick={settings}><Settings/></IconButton>
        <IconButton aria-label="New chat" disabled={!ready} onClick={create}><SquarePen/></IconButton>
      </> : <>
        <div className="search">
          <Search size={18}/>
          <Input ref={field} autoFocus type="search" enterKeyHint="search" variant="inline"
            aria-label="Search chats" placeholder="Search chats" value={query}
            onChange={e => { setQuery(e.currentTarget.value); setLimit(pageSize); }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") { e.preventDefault(); cancelSearch(); }
            }}/>
          {query && <IconButton aria-label="Clear search" onClick={() => {
            setQuery("");
            field.current?.focus();
          }}><X/></IconButton>}
        </div>
        <Button variant="ghost" onClick={cancelSearch}>Cancel</Button>
      </>}
    </header>
    <div className="list-tools">
      <HostPicker {...choice}/>
    </div>
    {issue && <div className="connection">
      <p role="status">{issue}</p>
      <Button variant="ghost" onClick={ready ? refresh : retry}>Retry</Button>
    </div>}
    {drafts.error && <p className="connection" role="alert">{drafts.error}</p>}
    <RefreshableList enabled={visible && ready} refresh={refresh} onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 300 && limit < filtered.length) setLimit(limit + pageSize);
    }}>
      {filtered.slice(0, limit).map(row => <div role="listitem" key={row.key}>
        <Button variant="ghost" className="chat-row" onClick={() => open(row)}>
          <SessionRow title={row.title} cwd={row.cwd} draft={!!row.draft} status={row.session?.status}
            updatedAt={row.session?.updatedAt} today={today}/>
        </Button>
      </div>)}
      {!filtered.length && !issue && <div className="empty">
        {term ? <h2>No matching chats</h2> : !sessions ? <p role="status">Loading chats…</p> :
          <><h2>No chats yet</h2><p>Start a chat on {choice.host.name}.</p>
            <Button variant="primary" shape="pill" disabled={!ready} onClick={create}>Start a chat</Button></>}
      </div>}
    </RefreshableList>
  </main>;
}
