import { autoUpdate, flip, offset, shift, size } from "@floating-ui/react";
import { createContext, useCallback, useContext } from "react";

export const OverlayBoundary = createContext<(() => HTMLElement) | undefined>(undefined);

export function useOverlayLayout(open: boolean, gap: number) {
  const getBoundary = useContext(OverlayBoundary);
  const boundary = open ? getBoundary?.() : undefined;
  const limits = { boundary, padding: 4 };
  const whileElementsMounted = useCallback<typeof autoUpdate>((reference, floating, update) => {
    const cleanup = autoUpdate(reference, floating, update);
    if (!boundary) return cleanup;
    const observer = new ResizeObserver(update);
    observer.observe(boundary);
    return () => { observer.disconnect(); cleanup(); };
  }, [boundary]);

  return {
    strategy: "fixed" as const,
    whileElementsMounted,
    middleware: [
      // Flip above/below for height. A narrow viewport should only slide the popup sideways.
      offset(gap), flip({ ...limits, crossAxis: false }), shift(limits),
      size({ ...limits, apply({ availableWidth, availableHeight, elements }) {
        const style = elements.floating.style;
        style.setProperty("--overlay-width", `${Math.max(0, availableWidth)}px`);
        style.setProperty("--overlay-height", `${Math.max(0, availableHeight)}px`);
      } }),
    ],
  };
}
