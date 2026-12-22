import { useCallback, useLayoutEffect, useRef } from "react";

// Let WebKit own vertical scrolling and text selection. Only a rightward
// drag beginning at the leading edge can take over the current page.
export function useBackGesture(blocked: boolean, back: () => void) {
  const page = useRef<HTMLElement>(null);
  const closing = useRef(false);
  const close = useCallback(() => {
    const el = page.current;
    if (!el || blocked || closing.current) return;
    closing.current = true;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return back();
    const animation = el.animate([{ transform: getComputedStyle(el).transform }, { transform: "translateX(100%)" }],
      { duration: 210, easing: "cubic-bezier(.25,.68,.25,1)", fill: "forwards" });
    animation.onfinish = () => { if (page.current === el) back(); };
  }, [blocked, back]);

  useLayoutEffect(() => {
    const el = page.current!;
    const animation = !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      el.animate([{ transform: "translateX(100%)" }, { transform: "none" }],
        { duration: 260, easing: "cubic-bezier(.2,.78,.25,1)" });
    return () => { if (animation) animation.cancel(); };
  }, []);

  useLayoutEffect(() => {
    const el = page.current!;
    if (blocked) return;
    let start: { x: number; y: number; time: number } | undefined;
    let distance = 0;
    function begin(e: TouchEvent) {
      const touch = e.touches[0]!;
      if (closing.current || e.touches.length !== 1 || touch.clientX > 34) return;
      if ((e.target as Element).closest("button, input, textarea, a, [contenteditable]")) return;
      start = { x: touch.clientX, y: touch.clientY, time: e.timeStamp };
    }
    function move(e: TouchEvent) {
      if (!start) return;
      const touch = e.touches[0]!;
      const dx = touch.clientX - start.x;
      if (e.touches.length !== 1 || (!distance && (dx < -4 || Math.abs(touch.clientY - start.y) > 10))) {
        reset();
        return;
      }
      if (!distance && dx < 8) return;
      if (e.cancelable) e.preventDefault();
      distance = Math.max(dx, 0);
      el.style.transform = "translate3d(" + distance + "px,0,0)";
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
      if (start && (distance > el.clientWidth * 0.36 || (distance > 55 && distance / (e.timeStamp - start.time) > .6))) {
        close();
      } else reset();
    }
    el.addEventListener("touchstart", begin, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", finish);
    el.addEventListener("touchcancel", reset);
    return () => {
      el.removeEventListener("touchstart", begin);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", finish);
      el.removeEventListener("touchcancel", reset);
      el.style.removeProperty("transform");
    };
  }, [blocked, close]);
  return { page, close };
}
