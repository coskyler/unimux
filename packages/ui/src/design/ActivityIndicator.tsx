import "./activity.css";

function syncWorkingPulse(indicator: HTMLSpanElement | null) {
  if (!indicator) return;
  // Anchor both halves of the alternating pulse to the same clock across webviews.
  for (const animation of indicator.getAnimations({ subtree: true })) {
    if (!(animation instanceof CSSAnimation) || animation.animationName !== "working-pulse") continue;
    const duration = animation.effect?.getTiming().duration;
    if (typeof duration === "number" && duration > 0) animation.startTime = -(performance.timeOrigin % (2 * duration));
  }
}

export function ActivityIndicator({ kind, count, className = "" }: {
  kind: "working" | "unread"; count?: number; className?: string;
}) {
  const working = kind === "working";
  return <span className={`activity-indicator ${className}`} data-activity={kind}
    ref={working ? syncWorkingPulse : undefined} role="img" aria-label={working ? "Working" : "Unread"}>{count}</span>;
}
