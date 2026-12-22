import { getOverflowAncestors, useFloating } from "@floating-ui/react";
import { useLayoutEffect, type KeyboardEventHandler, type ReactNode } from "react";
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

export function PopupSurface({ anchor, children, onClose, onKeyDown, className, label, deferred }: {
  anchor: PopupAnchor;
  children: ReactNode;
  onClose(): void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  className?: string;
  label?: string;
  /** Listen for dismissal while waiting for content to measure. */
  deferred?: boolean;
}) {
  const layout = useOverlayLayout(true, anchor.placement ? 4 : 0);
  const { refs, floatingStyles, isPositioned } = useFloating({
    ...layout, placement: anchor.placement === "above" ? "top-start" : "bottom-start",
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
    if (deferred) anchor.element.focus({ preventScroll: true });
    else if (label && menu && !menu.contains(document.activeElement)) menu.focus({ preventScroll: true });

    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || menu?.contains(event.target)) return;
      if ((label || anchor.placement === "above") && anchor.element.contains(event.target)) {
        // WebKit can focus the pane on press, closing the picker before the trigger's click toggles it.
        if (label && event.button === 0 && anchor.element instanceof HTMLButtonElement) {
          event.preventDefault();
          anchor.element.focus({ preventScroll: true });
        }
        return;
      }
      onClose();
    }

    function dismiss(event: KeyboardEvent) {
      if (deferred && event.key === "Tab" && !event.isComposing) return onClose();
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // Disabling a focused action can move focus to body, where Escape would stop the active turn.
      const target = event.target;
      if (!(target instanceof Node) || (target !== document.body && !menu?.contains(target) && !anchor.element.contains(target))) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchor.element.focus({ preventScroll: true });
    }

    // Check clipping after layout. During a window resize Dockview can still have its old bounds.
    const visibility = new IntersectionObserver(entries => {
      if (!entries.at(-1)?.isIntersecting) onClose();
    });
    visibility.observe(anchor.element);

    // Control pickers follow their trigger. A context menu belongs to the clicked point.
    const dismissOnScroll = anchor.placement ? [] : getOverflowAncestors(anchor.element);
    document.addEventListener("pointerdown", outside, true);
    if (label) document.addEventListener("keydown", dismiss, true);
    for (const ancestor of dismissOnScroll) ancestor.addEventListener("scroll", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      visibility.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", dismiss, true);
      for (const ancestor of dismissOnScroll) ancestor.removeEventListener("scroll", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, label, onClose, refs.floating, deferred]);

  if (deferred) return null;

  return createPortal(
    <div className={`popup-surface popup-menu scroll-y scroll-isolated${className ? ` ${className}` : ""}`} ref={refs.setFloating}
      style={{ ...floatingStyles, opacity: isPositioned ? undefined : 0 }}
      role={label ? "dialog" : "menu"} aria-label={label} tabIndex={label ? -1 : undefined} onKeyDown={onKeyDown}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (label && next && !event.currentTarget.contains(next) && !anchor.element.contains(next)) onClose();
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
