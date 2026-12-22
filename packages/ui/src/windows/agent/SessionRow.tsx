import { memo } from "react";
import { CircleDashed, CircleHelp, Folder } from "lucide-react";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { directoryName } from "./useAgentChat";

export function sessionTitle(session: SessionSummary) {
  return session.title || "Untitled chat";
}

function when(iso: string, today: string) {
  const date = new Date(iso);
  return date.toDateString() === today
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Polls replace session objects even when the visible fields are unchanged.
export const SessionRow = memo(function SessionRow({ title, cwd, draft, login, status, updatedAt, today }: {
  title: string; cwd?: string; draft?: boolean; login?: string; status?: SessionSummary["status"]; updatedAt?: string; today: string;
}) {
  return <span className="session-row">
    <span className="session-main">
      <span className="session-title">{title}</span>
      <span className="session-detail">
        {draft && <strong>Draft</strong>}
        {!login && status === "waiting" ? <><CircleHelp size={15}/>Needs input</> :
          !login && status === "running" ? <><CircleDashed size={15}/>Working</> :
            cwd && <><Folder size={14}/><span>{directoryName(cwd)}</span></>}
        {login && <span>· {login}{status !== "idle" && " · " + status}</span>}
      </span>
    </span>
    {updatedAt && <time dateTime={updatedAt}>{when(updatedAt, today)}</time>}
  </span>;
});
