import { useEffect, useRef, type TouchEvent as ReactTouchEvent } from "react";

export type TouchTooltips = { onHold?(): void };

// Assume an action unless the caller explicitly opts into tap. A submit
// button, for example, can have an action without an onClick handler.
export function useTouchTooltip(touch: TouchTooltips | undefined, tap: boolean, open: boolean, change: (show: boolean) => void) {
  const gesture = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => gesture.current?.abort(), [touch, tap]);

  if (!touch) return;
  function start(event: ReactTouchEvent<HTMLElement>) {
    gesture.current?.abort();
    if (event.touches.length !== 1) return;
    const { clientX, clientY } = event.touches[0]!;
    const controller = new AbortController();
    gesture.current = controller;
    const { signal } = controller;
    const options = { capture: true, signal };
    const cancel = () => controller.abort();
    let held = false;
    const timer = tap ? undefined : setTimeout(() => {
      held = true;
      change(true);
      touch?.onHold?.();
    }, 450);
    signal.onabort = () => {
      clearTimeout(timer);
      if (held) change(false);
    };

    document.addEventListener("touchstart", cancel, options);
    document.addEventListener("touchcancel", cancel, options);
    document.addEventListener("visibilitychange", cancel, options);
    document.addEventListener("touchmove", e => {
      const point = e.touches[0];
      if (point && Math.hypot(point.clientX - clientX, point.clientY - clientY) <= 10) return;
      // A held control still needs to consume the release if the finger drifts.
      if (held) change(false);
      else cancel();
    }, { ...options, passive: true });
    document.addEventListener("touchend", e => {
      // Suppress WebKit's synthesized click, including native form submission.
      if (tap || held) e.preventDefault();
      if (tap) change(!open);
      cancel();
    }, { ...options, passive: false });
  }
  return { reference: { onTouchStart: start } };
}
