import { MAX_PROMPT_CHARS } from "@unimux/agent-protocol/constants";
import { useLayoutEffect, useRef, useState } from "react";
import { AgentConnectionError, errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import type { SessionState } from "../../agentClient/session";
import { Button } from "../../design/Button";
import { InteractionCard } from "./InteractionCard";

interface Prompt {
  clientMessageId: string;
  text: string;
}

export function Conversation({ data, online }: { data: SessionState; online: boolean }) {
  const client = useAgentClient();
  const { session, rows, historyBefore, pending, settlementPending } = data;
  const { id: sessionId, turnId, status } = session;
  const [draft, setDraft] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<Prompt>();
  const [sending, setSending] = useState(false);
  const [stoppingTurn, setStoppingTurn] = useState<string>();
  const [reopening, setReopening] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const viewport = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const pageAnchor = useRef<{ before: number; height: number; top: number } | null>(null);
  const busy = status === "running" || status === "waiting";
  const canSend = online && status === "idle" && !sending && !unconfirmed && !!draft.trim();
  const provider = session.provider === "claude" ? "Claude" : session.provider === "codex" ? "Codex" : session.provider;
  const statusText = settlementPending ? "Saving turn…" : stoppingTurn && stoppingTurn === turnId ? "Stopping…" :
    status === "waiting" ? "Waiting for input" : status === "running" ? "Running" : status === "closed" ? "Closed" : "Ready";

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!list) return;
    const anchor = pageAnchor.current;
    if (anchor && historyBefore !== anchor.before) {
      list.scrollTop = anchor.top + list.scrollHeight - anchor.height;
      pageAnchor.current = null;
    } else if (followBottom.current) {
      list.scrollTop = list.scrollHeight;
    }
  }, [historyBefore, rows]);

  async function send(prompt: Prompt) {
    if (sending || !online) return;
    setSending(true);
    setError(undefined);
    try {
      await client.request("session.send", { sessionId, ...prompt });
      setDraft((current) => current === prompt.text ? "" : current);
      setUnconfirmed(undefined);
    } catch (failure) {
      setUnconfirmed(failure instanceof AgentConnectionError ? prompt : undefined);
      setError(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  function sendDraft() {
    if (canSend) {
      const clientMessageId = crypto.getRandomValues(new Uint32Array(4)).join("-");
      void send({ clientMessageId, text: draft });
    }
  }

  async function stop() {
    if (!turnId || stoppingTurn === turnId) return;
    setStoppingTurn(turnId);
    setError(undefined);
    try {
      const result = await client.request("session.interrupt", { sessionId, turnId });
      if (!result.accepted) setStoppingTurn(undefined);
    } catch (failure) {
      setStoppingTurn(undefined);
      setError(errorText(failure));
    }
  }

  async function resume() {
    setReopening(true);
    setError(undefined);
    try {
      await client.request("session.reopen", { sessionId });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setReopening(false);
    }
  }

  async function older() {
    const list = viewport.current;
    if (!list || historyBefore === null || loading) return;
    pageAnchor.current = { before: historyBefore, height: list.scrollHeight, top: list.scrollTop };
    followBottom.current = false;
    setLoading(true);
    setError(undefined);
    try {
      await client.older(sessionId);
    } catch (failure) {
      pageAnchor.current = null;
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="agent-conversation">
      <header className="agent-session">
        <strong>{provider}</strong>
        <span className="agent-directory-name" title={session.cwd}>{session.cwd}</span>
        <span role="status" className="agent-muted">{online ? statusText : "Offline"}</span>
      </header>
      <div className="agent-transcript" role="region" aria-label="Conversation" tabIndex={0} ref={viewport}
        onScroll={(event) => {
          const list = event.currentTarget;
          followBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight <= 32;
        }}>
        {historyBefore !== null && (
          <Button disabled={!online || loading} onClick={() => void older()}>{loading ? "Loading…" : "Load earlier messages"}</Button>
        )}
        {rows.map((row) => row.kind === "tool" ? (
          <details className="agent-tool" key={row.id}>
            <summary>{row.text}</summary>
            {row.detail && <pre>{row.detail}</pre>}
          </details>
        ) : (
          <article className={`agent-message agent-message--${row.kind}`} key={row.id}>
            {row.kind === "user" && <h3>You</h3>}
            {row.kind === "assistant" && <h3>{provider}</h3>}
            <p>{row.text}</p>
            {row.detail && <pre>{row.detail}</pre>}
          </article>
        ))}
      </div>
      {pending.length > 0 && (
        <div className="agent-interactions">
          {pending.map((request) => <InteractionCard key={request.id} sessionId={sessionId} request={request} online={online} />)}
        </div>
      )}
      {error && <p role="alert" className="agent-error">{error}</p>}
      {unconfirmed && (
        <div className="agent-notice">
          <span>Delivery is unconfirmed.</span>
          <Button disabled={!online || sending} onClick={() => void send(unconfirmed)}>Retry send</Button>
        </div>
      )}
      {status === "closed" ? (
        <div className="agent-actions agent-composer">
          <Button variant="primary" disabled={!online || reopening} onClick={() => void resume()}>Resume session</Button>
        </div>
      ) : (
        <form className="agent-composer" onSubmit={(event) => { event.preventDefault(); sendDraft(); }}>
          <textarea className="agent-field" aria-label="Message" placeholder="Message" rows={2} value={draft}
            maxLength={MAX_PROMPT_CHARS} onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                sendDraft();
              }
            }} />
          <div className="agent-actions">
            {busy && <Button disabled={!online || !turnId || stoppingTurn === turnId || settlementPending}
              onClick={() => void stop()}>Stop</Button>}
            <Button type="submit" variant="primary" disabled={!canSend}>Send</Button>
          </div>
        </form>
      )}
    </div>
  );
}
