import type { ProviderStatus, SessionSummary } from "@unimux/agent-protocol";
import { useEffect, useState, type FormEvent } from "react";
import { errorText, AgentConnectionError } from "../../agentClient/client";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import { Button } from "../../design/Button";
import type { AgentSetup } from "./AgentWindow";

const PAGE_SIZE = 25;

export function AgentLauncher({ setup, onChange, onAttach }: {
  setup: AgentSetup;
  onChange(patch: Partial<Pick<AgentSetup, "provider" | "cwd">>): void;
  onAttach(sessionId: string): void;
}) {
  const client = useAgentClient();
  const connection = useAgentConnection();
  const [mode, setMode] = useState<"new" | "recent">("new");
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [catalogError, setCatalogError] = useState<string>();
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const online = connection.phase === "ready";
  const provider = providers.find(({ id }) => id === setup.provider);

  useEffect(() => {
    if (!online) return;
    let current = true;
    setCatalogError(undefined);
    if (mode === "new") {
      void client.providers().then(
        (items) => { if (current) setProviders(items); },
        (failure: unknown) => { if (current) setCatalogError(errorText(failure)); },
      );
    } else {
      setSessions(undefined);
      void client.request("sessions.list", { limit: PAGE_SIZE }).then(
        (items) => { if (current) { setSessions(items); setMore(items.length > 0); } },
        (failure: unknown) => { if (current) setCatalogError(errorText(failure)); },
      );
    }
    return () => { current = false; };
  }, [client, mode, online, refresh]);

  async function start(event: FormEvent) {
    event.preventDefault();
    const cwd = setup.cwd;
    if (!online || busy || !provider?.available || !cwd?.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const session = await client.request("session.create", { provider: provider.id, cwd });
      onAttach(session.id);
    } catch (failure) {
      if (failure instanceof AgentConnectionError) {
        setMode("recent");
        setError("The daemon did not confirm creation. Check Recent sessions for the result.");
      } else {
        setError(errorText(failure));
      }
    } finally {
      setBusy(false);
    }
  }

  async function browse() {
    setBusy(true);
    setError(undefined);
    try {
      const directory = await client.chooseDirectory(setup.cwd);
      if (directory) onChange({ cwd: directory });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function loadMore() {
    const last = sessions?.at(-1);
    if (!last || loadingMore) return;
    setLoadingMore(true);
    setError(undefined);
    try {
      const items = await client.request("sessions.list", { limit: PAGE_SIZE, before: { id: last.id, createdAt: last.createdAt } });
      setSessions((current) => current?.at(-1)?.id === last.id ? [...current, ...items] : current);
      setMore(items.length > 0);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="agent-launcher">
      <div className="agent-launcher-content">
        <h2>Agent</h2>
        <div className="agent-actions" role="group" aria-label="Session options">
          <Button aria-pressed={mode === "new"} disabled={busy} onClick={() => { setError(undefined); setMode("new"); }}>New session</Button>
          <Button aria-pressed={mode === "recent"} disabled={busy} onClick={() => { setError(undefined); setMode("recent"); }}>Recent sessions</Button>
        </div>
        {!online && (
          <div className="agent-notice" role="status">
            <span>{connection.error ?? "Connecting to the agent daemon…"}</span>
            {connection.phase === "offline" && <Button onClick={client.retry}>Reconnect</Button>}
          </div>
        )}
        {error && <p role="alert" className="agent-error">{error}</p>}
        {catalogError && (
          <div className="agent-notice" role="alert">
            <span>{catalogError}</span>
            {online && <Button onClick={() => setRefresh((value) => value + 1)}>Retry</Button>}
          </div>
        )}
        {mode === "new" ? (
          <form className="agent-form" onSubmit={(event) => void start(event)}>
            <label>
              Provider
              <select className="agent-field" value={setup.provider ?? ""} disabled={!online || busy}
                onChange={(event) => onChange({ provider: event.currentTarget.value })}>
                <option value="">Choose a provider</option>
                {setup.provider && !provider && <option value={setup.provider} disabled>{setup.provider}</option>}
                {providers.map(({ id, name, available }) => (
                  <option key={id} value={id} disabled={!available}>{name}{available ? "" : " (unavailable)"}</option>
                ))}
              </select>
            </label>
            {providers.filter(({ available }) => !available).map(({ id, name, detail }) => (
              <p className="agent-muted" key={id}>{name}: {detail ?? "Unavailable"}</p>
            ))}
            <div className="agent-directory">
              <label>
                Working directory
                <input className="agent-field" type="text" value={setup.cwd ?? ""} disabled={busy} maxLength={32768}
                  spellCheck={false} onChange={(event) => onChange({ cwd: event.currentTarget.value })} />
              </label>
              {connection.phase !== "unavailable" && <Button disabled={busy} onClick={() => void browse()}>Browse…</Button>}
            </div>
            <div className="agent-actions">
              <Button type="submit" variant="primary" disabled={!online || !provider?.available || !setup.cwd?.trim() || busy}>Start session</Button>
            </div>
          </form>
        ) : (
          <>
            {online && !catalogError && sessions === undefined && <p className="agent-muted" role="status">Loading sessions…</p>}
            {sessions?.length === 0 && <p className="agent-muted">No saved sessions.</p>}
            {sessions && sessions.length > 0 && (
              <ul className="agent-sessions">
                {sessions.map((session) => (
                  <li key={session.id}>
                    <button type="button" disabled={!online} onClick={() => onAttach(session.id)}>
                      <span>{session.provider === "claude" ? "Claude" : session.provider === "codex" ? "Codex" : session.provider} · {session.status}</span>
                      <span title={session.cwd}>{session.cwd}</span>
                      <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {more && sessions?.length !== 0 && <Button disabled={!online || loadingMore} onClick={() => void loadMore()}>Load more sessions</Button>}
          </>
        )}
      </div>
    </div>
  );
}
