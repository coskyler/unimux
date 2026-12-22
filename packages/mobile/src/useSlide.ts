import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";

// Sheets dismiss down and chats dismiss right.
export function useSlide(kind: "page" | "sheet", back: () => void, blocked = false, list?: RefObject<HTMLElement | null>) {
  const handle = useRef<HTMLElement>(null);
  const dismiss = useRef<() => void>(undefined);
  const close = useCallback(() => dismiss.current?.(), []);
  const disabled = useRef(blocked);
  useLayoutEffect(() => { disabled.current = blocked; }, [blocked]);

  useLayoutEffect(() => {
    const trigger = handle.current!;
    const sheet = kind === "sheet";
    const el = sheet ? trigger.closest("dialog")! : trigger;
    const behind = list?.current;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const axis = sheet ? "translateY" : "translateX";
    let closing = false;
    let slide: Animation | undefined;
    let reveal: Animation | undefined;
    let drag: { x: number; y: number; time: number; size: number; tracking: boolean; distance: number; velocity: number } | undefined;

    // Only sample presentation styles when settling. Ordinary moves write
    // compositor properties without reading layout or re-rendering the chat.
    function position(progress: number, duration = 0) {
      const options = { duration, easing: "cubic-bezier(.22,.74,.24,1)" };
      const animate = duration && !reduced;
      const from = animate && getComputedStyle(el).transform;
      const under = animate && behind && getComputedStyle(behind);
      const previous = under && { transform: under.transform, opacity: under.opacity };
      slide?.cancel();
      reveal?.cancel();
      el.style.transform = progress ? axis + "(" + progress * 100 + "%)" : "";
      slide = from ? el.animate([{ transform: from }, { transform: el.style.transform || "none" }], options) : undefined;
      if (behind && !reduced) {
        const transform = "translateX(" + (progress - 1) * 25 + "%)";
        const opacity = String(.72 + .28 * progress);
        Object.assign(behind.style, { transform, opacity });
        reveal = previous ? behind.animate([previous, { transform, opacity }], options) : undefined;
      }
      return slide;
    }

    dismiss.current = () => {
      if (disabled.current || closing) return;
      closing = true;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const remaining = drag ? 1 - drag.distance / drag.size : 1;
      if (sheet) el.dataset.closing = "";
      const animation = position(1, 110 + remaining * 130);
      if (animation) animation.onfinish = () => { if (handle.current === trigger) back(); };
      else back();
    };

    function begin(e: TouchEvent) {
      if (drag) cancel();
      if (disabled.current || closing || e.touches.length !== 1) return;
      const { clientX: x, clientY: y } = e.touches[0]!;
      const target = e.target as Element;
      if (target.closest("button, input, textarea, select, a, [contenteditable], .scroll-x, .agent-dock")) return;
      if (!sheet && document.getSelection()?.isCollapsed === false) return;
      drag = { x, y, time: e.timeStamp, size: sheet ? el.clientHeight : el.clientWidth, tracking: false, distance: 0, velocity: 0 };
      trigger.addEventListener("touchmove", move, { passive: false });
    }
    function move(e: TouchEvent) {
      if (!drag) return;
      if (disabled.current || closing || e.touches.length !== 1) return cancel();
      const dx = e.touches[0]!.clientX - drag.x;
      const dy = e.touches[0]!.clientY - drag.y;
      const delta = sheet ? dy : dx;
      if (!drag.tracking) {
        const cross = Math.abs(sheet ? dx : dy);
        if (Math.max(Math.abs(delta), cross) < 8) return;
        if (delta <= cross) return cancel();
        drag.tracking = true;
      }
      // With touch-action: none, iOS can deliver non-cancelable sheet moves.
      if (e.cancelable) e.preventDefault();
      const distance = Math.min(drag.size, Math.max(delta, 0));
      drag.velocity = (distance - drag.distance) / Math.max(e.timeStamp - drag.time, 8);
      drag.time = e.timeStamp;
      drag.distance = distance;
      position(distance / drag.size);
    }
    function cancel() {
      trigger.removeEventListener("touchmove", move);
      if (drag?.distance && !closing) position(0, 200);
      drag = undefined;
    }
    function finish(e: TouchEvent) {
      if (!drag) return;
      const { distance, size, velocity, time } = drag;
      const speed = e.timeStamp - time < 90 ? velocity : 0;
      if (speed > -.5 && (distance > size * .36 || (distance > 48 && speed > .6))) close();
      cancel();
    }

    if (!reduced) {
      position(1);
      position(0, 280);
    }
    trigger.addEventListener("touchstart", begin, { passive: true });
    trigger.addEventListener("touchend", finish);
    trigger.addEventListener("touchcancel", cancel);
    return () => {
      dismiss.current = undefined;
      trigger.removeEventListener("touchstart", begin);
      trigger.removeEventListener("touchmove", move);
      trigger.removeEventListener("touchend", finish);
      trigger.removeEventListener("touchcancel", cancel);
      slide?.cancel();
      reveal?.cancel();
      el.style.removeProperty("transform");
      if (behind) {
        behind.style.removeProperty("transform");
        behind.style.removeProperty("opacity");
      }
    };
  }, [kind, list, back, close]);
  return { handle, close };
}
