import type { SessionSummary } from "@unimux/daemon-protocol";
import { Button } from "../../design/Button";
import { PopupList } from "../../design/PopupList";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";
import { useAccounts } from "../../providers/Providers";
import { SessionRow, sessionTitle } from "./SessionRow";
import { useSessionList } from "./useSessionList";

export function RecentSessions({ anchor, onClose, onSelect }: {
  anchor: PopupAnchor;
  onClose(): void;
  onSelect(session: SessionSummary): void;
}) {
  const { entries } = useAccounts();
  const { sessions, error, refresh } = useSessionList();
  const today = new Date().toDateString();

  return <PopupSurface anchor={anchor} onClose={onClose} label="Recent sessions" className="agent-recent">
    {error ? <><p role="alert">{error}</p><Button onClick={refresh}>Retry</Button></> :
      !sessions ? <p role="status">Loading sessions…</p> :
      !sessions.length ? <p>No saved sessions.</p> :
      <PopupList title="Recent sessions" empty="No matching chats" pageSize={100}
        items={sessions.map(session => {
          const title = sessionTitle(session);
          const login = entries.find(entry => entry.id === session.loginId)?.name ?? "Unknown login";
          return {
            id: session.id, name: [title, session.cwd, login, session.model].join(" "), description: session.cwd,
            label: <SessionRow title={title} cwd={session.cwd} login={login} status={session.status}
              updatedAt={session.updatedAt} today={today}/>,
          };
        })}
        onDismiss={onClose} onPick={id => { onSelect(sessions.find(session => session.id === id)!); onClose(); }}/>
    }
  </PopupSurface>;
}
