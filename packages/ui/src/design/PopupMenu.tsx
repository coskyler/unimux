import { useFloating } from "@floating-ui/react";
import { useLayoutEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PopupActions } from "./PopupActions";
import { useOverlayLayout } from "./overlay";

export type PopupAnchor = { element: HTMLElement } & (
  | { placement: "above" | "below" }
  | { placement?: undefined; x: number; y: number }
);

export function above(element: HTMLElement): PopupAnchor {
  return { element, placement: "above" };
}

export function PopupSurface({ anchor, children, onClose, className, label }: {
  anchor: PopupAnchor;
  children: ReactNode;
  onClose(): void;
  className?: string;
  label?: string;
}) {
  const layout = useOverlayLayout(true, anchor.placement ? 4 : 0);
  const { refs, floatingStyles, isPositioned } = useFloating({
    ...layout, placement: anchor.placement === "above" ? "top-start" : "bottom-start",
    whileElementsMounted: (reference, floating, update) => layout.whileElementsMounted(reference, floating, () => {
      if (anchor.element.getClientRects().length) update();
      else onClose();
    }),
  });

  useLayoutEffect(() => {
    if (anchor.placement) {
      refs.setPositionReference(anchor.element);
      return;
    }
    const origin = anchor.element.getBoundingClientRect();
    refs.setPositionReference({
      contextElement: anchor.element,
      getBoundingClientRect() {
        const rect = anchor.element.getBoundingClientRect();
        return new DOMRect(anchor.x + rect.left - origin.left, anchor.y + rect.top - origin.top, 0, 0);
      },
    });
  }, [anchor, refs.setPositionReference]);

  useLayoutEffect(() => {
    const menu = refs.floating.current;
    if (!menu) return;
    if (label) menu.focus({ preventScroll: true });

    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || menu?.contains(event.target)) return;
      if ((label || anchor.placement === "above") && anchor.element.contains(event.target)) return;
      onClose();
    }
    function scroll(event: Event) {
      if (!(event.target instanceof Node) || !menu?.contains(event.target)) onClose();
    }

    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, label, onClose, refs.floating]);

  return createPortal(
    <div className={`popup-surface popup-menu scroll-y scroll-isolated${className ? ` ${className}` : ""}`} ref={refs.setFloating}
      style={{ ...floatingStyles, opacity: isPositioned ? undefined : 0 }}
      role={label ? "dialog" : "menu"} aria-label={label} tabIndex={label ? -1 : undefined}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (label && next && !event.currentTarget.contains(next) && !anchor.element.contains(next)) onClose();
      }}
      onKeyDown={(event) => {
        if (!label || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchor.element.focus({ preventScroll: true });
      }}>
      {children}
    </div>,
    document.body,
  );
}

export function PopupMenu({ anchor, actions, onClose }: {
  anchor: PopupAnchor;
  actions: Parameters<typeof PopupActions>[0]["actions"];
  onClose(): void;
}) {
  return (
    <PopupSurface anchor={anchor} onClose={onClose}>
      <PopupActions
        actions={actions}
        onSelect={onClose}
        onDismiss={() => {
          onClose();
          anchor.element.focus({ preventScroll: true });
        }}
      />
    </PopupSurface>
  );
}
