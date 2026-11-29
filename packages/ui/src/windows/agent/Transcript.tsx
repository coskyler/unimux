import { ArrowDown, ChevronDown, Terminal } from "lucide-react";
import { lazy, memo, Suspense, useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import { isClaudeSignInMessage, type SessionState, type TranscriptRow } from "../../agentClient/session";
import { Button } from "../../design/Button";
import { TurnFailure } from "./TurnFailure";
import type { ReactNode } from "react";

const AssistantMarkdown = lazy(() => import("./AssistantMarkdown"));
const EMPTY_ROWS: readonly TranscriptRow[] = [];
const FOLLOW_DISTANCE = 32;
type Activity = { id: string; turnId: string; tools: TranscriptRow[] };
type Anchor = { id: string; offset: number };

function collectEntries(rows: readonly TranscriptRow[]) {
  const entries: (TranscriptRow | Activity)[] = [];
  const signInFailures = new Set(rows.filter((row) => row.kind === "failure" &&
    row.errorCode === "authentication_required").map((row) => row.turnId));
  for (const row of rows) {
    if (row.kind === "assistant" && signInFailures.has(row.turnId) && isClaudeSignInMessage(row.text)) continue;
    if (!row.tool) {
      entries.push(row);
      continue;
    }
    const previous = entries.at(-1);
    if (previous && "tools" in previous && previous.turnId === row.tool.turnId) {
      previous.tools.push(row);
    } else {
      entries.push({ id: row.id, turnId: row.tool.turnId, tools: [row] });
    }
  }
  return entries;
}

function nearEnd(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_DISTANCE;
}

function captureAnchor(element: HTMLElement, target?: HTMLElement): Anchor | undefined {
  const top = element.getBoundingClientRect().top;
  const row = target ?? Array.from(element.querySelectorAll<HTMLElement>("[data-chat-row]"))
    .find((candidate) => candidate.getBoundingClientRect().bottom > top);
  if (!row?.dataset.chatRow) return;
  return { id: row.dataset.chatRow, offset: row.getBoundingClientRect().top - top };
}

function restoreAnchor(element: HTMLElement, anchor: Anchor | undefined) {
  if (!anchor) return;
  const row = element.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(anchor.id)}"]`);
  if (!row) return;
  const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
  if (Math.abs(offset - anchor.offset) > 1) element.scrollTop += offset - anchor.offset;
}

const Message = memo(function Message({ row }: { row: TranscriptRow }) {
  const deferredText = useDeferredValue(row.text);
  const body = row.streaming ? deferredText : row.text;
  return (
    <article className={`agent-message agent-message--${row.kind}`} data-chat-row={row.id}
      aria-label={row.kind === "user" ? "You" : row.kind === "assistant" ? "Assistant" : undefined}>
      {row.kind === "assistant" ? (
        <Suspense fallback={<p className="agent-prose-fallback">{body}</p>}>
          <AssistantMarkdown text={body} />
        </Suspense>
      ) : (
        <>
          <p>{row.text}</p>
          {row.detail && <pre>{row.detail}</pre>}
        </>
      )}
    </article>
  );
});

export function Transcript({ data, live, status, onOlder, onError, signIn }: {
  data?: SessionState;
  live: boolean;
  status?: string;
  onOlder(): Promise<void>;
  onError(message: string | undefined): void;
  signIn?(turnId: string): ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const reading = useRef<Anchor>(undefined);
  const pageAnchor = useRef<{ before: number; position?: Anchor }>(undefined);
  const disclosure = useRef<{ position?: Anchor }>(undefined);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [detached, setDetached] = useState(false);
  const [loading, setLoading] = useState(false);
  const rows = data?.rows ?? EMPTY_ROWS;
  const historyBefore = data?.historyBefore ?? null;
  const entries = useMemo(() => collectEntries(rows), [rows]);

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!list) return;
    const page = pageAnchor.current;
    if (page && page.before !== historyBefore) {
      restoreAnchor(list, page.position);
      pageAnchor.current = undefined;
      reading.current = captureAnchor(list);
      following.current = list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
      setDetached(!following.current);
    }
    if (disclosure.current) {
      restoreAnchor(list, disclosure.current.position);
      disclosure.current = undefined;
      reading.current = captureAnchor(list);
      following.current = list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
      setDetached(!following.current);
    }
    if (following.current) list.scrollTop = list.scrollHeight;
  }, [entries, expanded, historyBefore]);

  useLayoutEffect(() => {
    const list = viewport.current;
    const body = content.current;
    if (!list || !body) return;
    const observer = new ResizeObserver(() => {
      if (following.current) list.scrollTop = list.scrollHeight;
      else {
        restoreAnchor(list, reading.current);
        setDetached(list.scrollHeight - list.clientHeight - list.scrollTop > 1);
      }
    });
    observer.observe(list);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  function trackReading(list: HTMLDivElement) {
    following.current = nearEnd(list);
    setDetached(!following.current);
    if (!following.current || pageAnchor.current) reading.current = captureAnchor(list);
    if (pageAnchor.current) pageAnchor.current.position = reading.current;
  }

  function jumpToEnd() {
    following.current = true;
    setDetached(false);
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }

  function toggleActivity(id: string, row: HTMLElement | null) {
    if (viewport.current) {
      disclosure.current = { position: captureAnchor(viewport.current, row ?? undefined) };
      following.current = false;
    }
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  async function older() {
    const list = viewport.current;
    if (!list || historyBefore === null || loading) return;
    pageAnchor.current = { before: historyBefore, position: captureAnchor(list) };
    following.current = false;
    setDetached(true);
    setLoading(true);
    onError(undefined);
    try {
      await onOlder();
    } catch (failure) {
      pageAnchor.current = undefined;
      onError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="agent-transcript-region">
      <div className="agent-transcript" role="region" aria-label="Conversation" tabIndex={rows.length ? 0 : -1}
        ref={viewport} onScroll={(event) => trackReading(event.currentTarget)}>
        <div className="agent-lane agent-transcript-content" ref={content}>
          {historyBefore !== null && (
            <Button disabled={!live || loading} onClick={() => void older()}>{loading ? "Loading…" : "Load earlier messages"}</Button>
          )}
          {entries.map((entry) => {
            if (!("tools" in entry) && entry.kind === "failure") {
              return <div key={entry.id} data-chat-row={entry.id}>
                {entry.errorCode === "authentication_required" && entry.turnId
                  ? signIn?.(entry.turnId) ?? <p className="agent-muted">Claude Code sign-in was required.</p>
                  : <TurnFailure row={entry} />}
              </div>;
            }
            if (!("tools" in entry)) return <Message key={entry.id} row={entry} />;
            const active = entry.tools.findLast((tool) => tool.tool?.status === "running");
            const open = expanded.has(entry.id);
            const count = entry.tools.length;
            return (
              <section key={entry.id} className="agent-activity" data-chat-row={entry.id}>
                <Button variant="ghost" aria-expanded={open}
                  onClick={(event) => toggleActivity(entry.id, event.currentTarget.parentElement)}>
                  <Terminal size={14} aria-hidden="true" />
                  <span>{active ? `Running ${active.text}` : `${count} tool ${count === 1 ? "call" : "calls"}`}</span>
                  <ChevronDown size={12} className="agent-activity-chevron" aria-hidden="true" />
                </Button>
                {open && (
                  <ul>{entry.tools.map((tool) => (
                    <li key={tool.id}>
                      <div><span>{tool.text}</span><span className="agent-muted">{tool.tool?.status}</span></div>
                      {tool.detail && <pre>{tool.detail}</pre>}
                    </li>
                  ))}</ul>
                )}
              </section>
            );
          })}
          {status && <p className="agent-run-state" role="status"><span aria-hidden="true" />{status}</p>}
        </div>
      </div>
      {detached && (
        <div className="agent-jump">
          <Button onClick={jumpToEnd}><ArrowDown size={13} aria-hidden="true" />Jump to latest</Button>
        </div>
      )}
    </div>
  );
}
