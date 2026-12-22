import { memo } from "react";
import { CircleHelp, Folder } from "lucide-react";
import type { SessionListEntry, SessionSummary } from "@unimux/daemon-protocol";
import { ActivityIndicator } from "../../design/ActivityIndicator";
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

export const SessionRow = memo(function SessionRow({ title, cwd, draft, login, session, today }: {
  title: string; cwd?: string; draft?: boolean; login?: string; session?: SessionListEntry; today: string;
}) {
  return <span className="session-row">
    <span className="session-main">
      <span className="session-title">{title}</span>
      <span className="session-detail">
        {draft && <strong>Draft</strong>}
        {!login && session?.workState === "waiting" ? <><CircleHelp size={15}/>Needs input</> :
          cwd && <><Folder size={14}/><span>{directoryName(cwd)}</span></>}
        {login && <span>· {login}{session && session.status !== "idle" && " · " + session.status}</span>}
      </span>
    </span>
    {session && <span className="session-activity">
      {session.workState === "working" && <ActivityIndicator kind="working"/>}
      {session.unread && <ActivityIndicator kind="unread"/>}
      <time dateTime={session.updatedAt}>{when(session.updatedAt, today)}</time>
    </span>}
  </span>;
});
