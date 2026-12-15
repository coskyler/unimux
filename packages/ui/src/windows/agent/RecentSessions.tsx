import { Tooltip } from "../../design/Tooltip";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { useEffect, useState } from "react";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";
import { useAccounts } from "../../providers/Providers";
import { directoryName } from "./useAgentChat";

const PAGE_SIZE = 20;

export function RecentSessions({ anchor, onClose, onSelect }: {
  anchor: PopupAnchor;
  onClose(): void;
  onSelect(session: SessionSummary): void;
}) {
  const { entries } = useAccounts();
  const client = useAgentClient();
  const [items, setItems] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(undefined);
    void client.request("sessions.list", { limit: PAGE_SIZE }).then((sessions) => {
      if (current) {
        setItems(sessions);
        setMore(sessions.length > 0);
      }
    }, (failure: unknown) => {
      if (current) setError(errorText(failure));
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [client, revision]);

  async function older() {
    const before = items.at(-1);
    if (!before || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      const next = await client.request("sessions.list", { limit: PAGE_SIZE, before: { id: before.id, createdAt: before.createdAt } });
      setItems((visible) => [...visible, ...next]);
      setMore(next.length > 0);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  }

  return (
    <PopupSurface anchor={anchor} onClose={onClose} label="Recent sessions" className="agent-recent">
      <h2>Recent sessions</h2>
      {items.length > 0 && <ul>
        {items.map((session) => (
          <li key={session.id}>
            <Tooltip content={session.cwd}>
              <Button className="popup-action" variant="ghost"
                onClick={() => { onSelect(session); onClose(); }}>
                <span>{directoryName(session.cwd)}</span>
                <span className="agent-recent-meta">
                  <span>{entries.find(entry => entry.id === session.loginId)?.name ?? "Unknown login"} · {session.status}</span>
                  <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleDateString()}</time>
                </span>
              </Button>
            </Tooltip>
          </li>
        ))}
      </ul>}
      {loading && <p role="status">Loading sessions…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !error && !items.length && <p>No saved sessions.</p>}
      {error && !items.length && <Button onClick={() => setRevision((value) => value + 1)}>Retry</Button>}
      {more && <Button disabled={loading} onClick={() => void older()}>Load more sessions</Button>}
    </PopupSurface>
  );
}
