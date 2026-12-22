import { ActivityIndicator } from "../design/ActivityIndicator";

export function WorkspaceIndicators({ working, notices }: {
  working: number; notices: number;
}) {
  if (!working && !notices) return null;
  return <span className="workspace-indicators" aria-hidden="true">
    {working > 0 && <ActivityIndicator kind="working" count={working} className="workspace-working"/>}
    {notices > 0 && <ActivityIndicator kind="unread" count={notices} className="workspace-notices"/>}
  </span>;
}
