import { useCallback, useLayoutEffect, useRef } from "react";

// Only the sheet header or the leading edge of a page can claim a swipe.
// All other gestures stay with WebKit for scrolling and selection.
export function useSlide(kind: "page" | "sheet", back: () => void, blocked = false) {
  const handle = useRef<HTMLElement>(null);
  const sheet = kind === "sheet";
  const axis = sheet ? "translateY" : "translateX";
  const surface = useCallback(() => sheet ? handle.current?.closest("dialog") : handle.current, [sheet]);
  const closing = useRef(false);
  const close = useCallback(() => {
    const el = surface();
    if (!el || blocked || closing.current) return;
    closing.current = true;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return back();
    const animation = el.animate([{ transform: getComputedStyle(el).transform }, { transform: axis + "(100%)" }],
      { duration: 210, easing: "cubic-bezier(.25,.68,.25,1)", fill: "forwards" });
    animation.onfinish = () => { if (surface() === el) back(); };
  }, [blocked, back, axis, surface]);

  useLayoutEffect(() => {
    const el = surface()!;
    const animation = !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      el.animate([{ transform: axis + "(100%)" }, { transform: "none" }],
        { duration: 260, easing: "cubic-bezier(.2,.78,.25,1)" });
    return () => { if (animation) animation.cancel(); };
  }, [axis, surface]);

  useLayoutEffect(() => {
    const el = surface()!;
    const trigger = handle.current!;
    if (blocked) return;
    let start: { x: number; y: number; time: number } | undefined;
    let distance = 0;
    function begin(e: TouchEvent) {
      const touch = e.touches[0]!;
      if (closing.current || e.touches.length !== 1 || (!sheet && touch.clientX > 34)) return;
      if ((e.target as Element).closest("button, input, textarea, a, [contenteditable]")) return;
      start = { x: touch.clientX, y: touch.clientY, time: e.timeStamp };
    }
    function move(e: TouchEvent) {
      if (!start) return;
      const touch = e.touches[0]!;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const drag = sheet ? dy : dx;
      if (e.touches.length !== 1 || (!distance && (drag < -4 || Math.abs(sheet ? dx : dy) > 10))) {
        reset();
        return;
      }
      if (!distance && drag < 8) return;
      if (e.cancelable) e.preventDefault();
      distance = Math.max(drag, 0);
      el.style.transform = axis + "(" + distance + "px)";
    }
    function reset() {
      if (distance && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        el.animate([{ transform: el.style.transform }, { transform: "none" }], { duration: 180, easing: "ease-out" });
      }
      el.style.removeProperty("transform");
      distance = 0;
      start = undefined;
    }
    function finish(e: TouchEvent) {
      if (start && (distance > (sheet ? el.clientHeight : el.clientWidth) * 0.36 || (distance > 55 && distance / (e.timeStamp - start.time) > .6))) {
        close();
      } else reset();
    }
    trigger.addEventListener("touchstart", begin, { passive: true });
    trigger.addEventListener("touchmove", move, { passive: false });
    trigger.addEventListener("touchend", finish);
    trigger.addEventListener("touchcancel", reset);
    return () => {
      trigger.removeEventListener("touchstart", begin);
      trigger.removeEventListener("touchmove", move);
      trigger.removeEventListener("touchend", finish);
      trigger.removeEventListener("touchcancel", reset);
      el.style.removeProperty("transform");
    };
  }, [blocked, close, sheet, axis, surface]);
  return { handle, close };
}
