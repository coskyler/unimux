import { useEffectEvent, useLayoutEffect, useState, type RefObject } from "react";

function pageIsMeasured(viewport: HTMLElement) {
  if (!viewport.clientHeight || !viewport.querySelector("[data-transcript-key]")) return false;
  const bounds = viewport.getBoundingClientRect();
  for (const block of viewport.querySelectorAll("[data-layout-pending]")) {
    const row = block.closest("[data-transcript-key]");
    if (!row) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom >= bounds.top && rect.top < bounds.bottom) return false;
  }
  return true;
}

// Coordinate the first visible page only. Leave continuing layout changes to the virtualizer.
export function useTranscriptReveal(viewport: RefObject<HTMLDivElement | null>, visible: boolean, hasRows: boolean, loaded: boolean, filling: boolean) {
  const [revealed, setRevealed] = useState(false);
  const ready = useEffectEvent(() => !filling);
  useLayoutEffect(() => {
    const list = viewport.current;
    if (!list || !visible || !loaded || revealed) return;
    if (!hasRows) { setRevealed(true); return; }
    const deadline = performance.now() + 1000;
    let frame = requestAnimationFrame(check);
    function check(now: number) {
      if (now >= deadline || (ready() && pageIsMeasured(list!))) setRevealed(true);
      else frame = requestAnimationFrame(check);
    }
    return () => cancelAnimationFrame(frame);
  }, [viewport, visible, hasRows, loaded, revealed]);
  return revealed;
}
