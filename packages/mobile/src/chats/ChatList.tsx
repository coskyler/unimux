import { memo, type Ref, useEffect, useMemo, useState } from "react";
import { CircleDashed, CircleHelp, Folder, Search, Settings, SquarePen, X } from "lucide-react";
import type { SessionListCursor, SessionSummary } from "@unimux/daemon-protocol";
import { type AgentClient, directoryName, errorText, useAgentConnection } from "@unimux/ui/chat";
import { Button, IconButton, Input } from "@unimux/ui/design";
import { HostPicker, type HostChoice } from "./HostPicker";
import { type Draft, type Drafts, sessionId } from "./drafts";

const pageSize = 100;

// The daemon pages by creation time. Sort the metadata by activity only
// after following its cursor, so an old conversation can resurface.
function useSessions(client: AgentClient, enabled: boolean) {
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [error, setError] = useState<string>();
  const [revision, reload] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let next: ReturnType<typeof setTimeout>;
    async function load() {
      const all: SessionSummary[] = [];
      let before: SessionListCursor | undefined;
      try {
        do {
          const page = await client.request("sessions.list", { before, limit: pageSize });
          if (cancelled) return;
          all.push(...page);
          if (page.length < pageSize) break;
          if (!before) setSessions(current => current ?? page);
          const { id, createdAt } = page.at(-1)!;
          before = { id, createdAt };
        } while (!cancelled);
        setSessions(all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        setError(undefined);
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
      if (!cancelled) next = setTimeout(load, 15_000);
    }
    void load();
    return () => { cancelled = true; clearTimeout(next); };
  }, [client, enabled, revision]);
  return { sessions, error, refresh: () => reload(n => n + 1) };
}

type Row = { draft?: Draft; session?: SessionSummary; key: string; title: string; cwd?: string };

function rows(sessions: SessionSummary[], drafts: Drafts) {
  const entries = drafts.list();
  const bySession = new Map(entries.map(draft => [sessionId(draft.state), draft]));
  const pending = new Set(entries);
  const saved: Row[] = sessions.map(session => {
    const draft = bySession.get(session.id);
    if (draft) pending.delete(draft);
    return { key: "session." + session.id, title: session.title || "Untitled chat", cwd: session.cwd, session, draft };
  });
  const unsent: Row[] = Array.from(pending, draft => ({
    key: draft.key, draft, cwd: draft.state.mode === "setup" ? draft.state.cwd : undefined,
    title: draft.state.draft || draft.state.pending?.text || draft.state.attachments?.[0]?.name || "Unsent draft",
  }));
  return [...unsent, ...saved];
}

function when(iso: string, today: string) {
  const date = new Date(iso);
  return date.toDateString() === today
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Polls replace session objects even when the visible fields are unchanged.
const RowContent = memo(function RowContent({ title, cwd, draft, status, updatedAt, today }: {
  title: string; cwd?: string; draft: boolean; status?: SessionSummary["status"]; updatedAt?: string; today: string;
}) {
  return <>
    <span className="row-main">
      <span className="chat-label">{title}</span>
      <span className="chat-detail">
        {draft && <strong>Draft</strong>}
        {status === "waiting" ? <><CircleHelp size={15}/>Needs input</> :
          status === "running" ? <><CircleDashed size={15}/>Working</> :
            cwd && <><Folder size={14}/><span>{directoryName(cwd)}</span></>}
      </span>
    </span>
    {updatedAt && <time dateTime={updatedAt}>{when(updatedAt, today)}</time>}
  </>;
});

export function ChatList({ ref, client, choice, drafts, visible, open, settings, create, retry }: {
  ref: Ref<HTMLElement>;
  client: AgentClient; choice: HostChoice; drafts: Drafts; visible: boolean;
  open(row: Row): void; settings(): void; create(): void; retry(): void;
}) {
  const connection = useAgentConnection();
  const ready = connection.phase === "ready";
  const { sessions, error, refresh } = useSessions(client, visible && ready);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const items = useMemo(() => rows(sessions ?? [], drafts), [drafts, sessions, visible]);
  const term = query.trim().toLowerCase();
  const filtered = term ? items.filter(row =>
    [row.title, row.cwd, row.session?.model, row.draft?.state.draft].some(text => text?.toLowerCase().includes(term))) : items;
  const issue = ready ? error : connection.error;
  const today = new Date().toDateString();
  return <main ref={ref} className="screen chat-list" inert={!visible} aria-hidden={!visible}>
    <header className="bar">
      <h1>Chats</h1>
      <IconButton aria-label="Settings" onClick={settings}><Settings/></IconButton>
      <IconButton aria-label="New chat" disabled={!ready} onClick={create}><SquarePen/></IconButton>
    </header>
    <div className="list-tools">
      <HostPicker {...choice}/>
      <div className="search">
        <Search size={18}/>
        <Input type="search" variant="inline" aria-label="Search chats" placeholder="Search chats" value={query}
          onChange={e => { setQuery(e.currentTarget.value); setLimit(pageSize); }}/>
        {query && <IconButton aria-label="Clear search" onClick={() => setQuery("")}><X/></IconButton>}
      </div>
    </div>
    {issue && <div className="connection">
      <p role="status">{issue}</p>
      <Button variant="ghost" onClick={ready ? refresh : retry}>Retry</Button>
    </div>}
    {drafts.error && <p className="connection" role="alert">{drafts.error}</p>}
    <div className="chat-rows scroll-y" role="list" aria-label="Chats" onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 300 && limit < filtered.length) setLimit(limit + pageSize);
    }}>
      {filtered.slice(0, limit).map(row => <div role="listitem" key={row.key}>
        <Button variant="ghost" className="chat-row" onClick={() => open(row)}>
          <RowContent title={row.title} cwd={row.cwd} draft={!!row.draft} status={row.session?.status}
            updatedAt={row.session?.updatedAt} today={today}/>
        </Button>
      </div>)}
      {!filtered.length && !issue && <div className="empty">
        {term ? <h2>No matching chats</h2> : !sessions ? <p role="status">Loading chats…</p> :
          <><h2>No chats yet</h2><p>Start a chat on {choice.host.name}.</p>
            <Button variant="primary" shape="pill" disabled={!ready} onClick={create}>Start a chat</Button></>}
      </div>}
    </div>
  </main>;
}
