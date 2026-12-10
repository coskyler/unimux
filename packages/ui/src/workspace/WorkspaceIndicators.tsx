export function WorkspaceIndicators({ working, notices }: {
  working: number; notices: number;
}) {
  if (!working && !notices) return null;
  return <span className="workspace-indicators" aria-hidden="true">
    {working > 0 && <span className="workspace-indicator workspace-working">{working}</span>}
    {notices > 0 && <span className="workspace-indicator workspace-notices">{notices}</span>}
  </span>;
}
