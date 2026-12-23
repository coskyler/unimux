import { useLayoutEffect, useRef, type CSSProperties, type ReactNode, type UIEventHandler } from "react";
import { keyboardVisible, refreshFeedback } from "../native";

const threshold = 60;
const spokes = 8;

export function RefreshableList({ enabled, refresh, onScroll, children, label = "Chats" }: {
  enabled: boolean;
  label?: string;
  refresh(): Promise<void> | void;
  onScroll?: UIEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!enabled) return;
    const area = viewport.current!;
    const rows = list.current!;
    let drag: { x: number; y: number; height: number; distance: number; tapped: boolean } | undefined;
    let active = true;

    function start(event: TouchEvent) {
      if (drag) cancel();
      if (event.touches.length !== 1 || keyboardVisible() || rows.scrollTop > 0 || area.ariaBusy === "true") return;
      const { clientX: x, clientY: y } = event.touches[0]!;
      drag = { x, y, height: rows.clientHeight, distance: 0, tapped: false };
    }

    function move(event: TouchEvent) {
      if (!drag) return;
      if (event.touches.length !== 1) return cancel();
      const finger = event.touches[0]!;
      const delta = finger.clientY - drag.y;
      if (!area.hasAttribute("data-pulling")) {
        const cross = Math.abs(finger.clientX - drag.x);
        if (Math.max(Math.abs(delta), cross) < 4) return;
        if (delta <= cross) return cancel();
        area.dataset.pulling = "";
        refreshFeedback("prepare");
      }
      if (event.cancelable) event.preventDefault();
      // Match the diminishing travel of a rubber-banded scroll view.
      const travel = Math.max(0, delta) * .55;
      drag.distance = travel / (1 + travel / drag.height);
      area.style.setProperty("--pull", drag.distance + "px");
      area.style.setProperty("--progress", String(spokes * drag.distance / threshold));
      if (!drag.tapped && drag.distance >= threshold) {
        drag.tapped = true;
        refreshFeedback("impact");
      }
    }

    function cancel() {
      drag = undefined;
      delete area.dataset.pulling;
      area.style.removeProperty("--pull");
    }

    async function release() {
      if (!drag) return;
      const ready = drag.distance >= threshold;
      cancel();
      if (!ready) return;
      area.ariaBusy = "true";
      // Give a fast local response enough time to settle into the spinner.
      await Promise.all([refresh(), new Promise(resolve => setTimeout(resolve, 320))]);
      if (active) area.removeAttribute("aria-busy");
    }

    rows.addEventListener("touchstart", start, { passive: true });
    rows.addEventListener("touchmove", move, { passive: false });
    rows.addEventListener("touchend", release);
    rows.addEventListener("touchcancel", cancel);
    return () => {
      active = false;
      cancel();
      area.removeAttribute("aria-busy");
      rows.removeEventListener("touchstart", start);
      rows.removeEventListener("touchmove", move);
      rows.removeEventListener("touchend", release);
      rows.removeEventListener("touchcancel", cancel);
    };
  }, [enabled, refresh]);

  return <div className="refresh-viewport" ref={viewport}>
    <svg className="refresh-spinner" aria-hidden="true" viewBox="0 0 24 24">
      {Array.from({ length: spokes }, (_, i) => <line key={i} x1="12" x2="12" y1="2" y2="6"
        transform={`rotate(${360 * i / spokes} 12 12)`} style={{ "--spoke": i } as CSSProperties}/>)}
    </svg>
    <div className="chat-rows scroll-y" role="list" aria-label={label} ref={list} onScroll={onScroll}>
      {children}
    </div>
  </div>;
}
