function syncWorkingPulse(indicator: HTMLSpanElement | null) {
  if (!indicator) return;
  // Anchor both halves of the alternating pulse to the same clock across webviews.
  for (const animation of indicator.getAnimations({ subtree: true })) {
    if (!(animation instanceof CSSAnimation) || animation.animationName !== "workspace-working-pulse") continue;
    const duration = animation.effect?.getTiming().duration;
    if (typeof duration === "number" && duration > 0) animation.startTime = -(performance.timeOrigin % (2 * duration));
  }
}

export function WorkspaceIndicators({ working, notices }: {
  working: number; notices: number;
}) {
  if (!working && !notices) return null;
  return <span className="workspace-indicators" aria-hidden="true">
    {working > 0 && <span ref={syncWorkingPulse} className="workspace-indicator workspace-working">{working}</span>}
    {notices > 0 && <span className="workspace-indicator workspace-notices">{notices}</span>}
  </span>;
}
