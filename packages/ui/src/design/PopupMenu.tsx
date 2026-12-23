import { getOverflowAncestors, useFloating } from "@floating-ui/react";
import { useContext, useLayoutEffect, type KeyboardEventHandler, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { preserveEditorFocus, TouchControls } from "./touch";
import { PopupActions } from "./PopupActions";
import { useOverlayLayout } from "./overlay";

export type PopupAnchor = { element: HTMLElement } & (
  | { placement: "above" | "below" }
  | { placement?: undefined; x: number; y: number }
);

export function above(element: HTMLElement): PopupAnchor {
  return { element, placement: "above" };
}

export function PopupSurface({ anchor, children, onClose, onKeyDown, className, label }: {
  anchor: PopupAnchor;
  children: ReactNode;
  onClose(): void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  className?: string;
  label?: string;
}) {
  const touch = useContext(TouchControls);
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
    if (!menu) return;
    const previous = document.activeElement;
    if (!touch && label && !menu.contains(previous)) menu.focus({ preventScroll: true });

    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || menu?.contains(event.target)) return;
      if ((label || anchor.placement === "above") && anchor.element.contains(event.target)) {
        // WebKit can focus the pane on press, closing the picker before the trigger's click toggles it.
        if (!touch && label && event.button === 0 && anchor.element instanceof HTMLButtonElement) {
          event.preventDefault();
          anchor.element.focus({ preventScroll: true });
        }
        return;
      }
      onClose();
    }

    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // Disabling a focused action can move focus to body, where Escape would stop the active turn.
      const target = event.target;
      if (!(target instanceof Node)) return;
      const retainedFocus = touch && target === previous;
      if (!retainedFocus && target !== document.body && !menu?.contains(target) && !anchor.element.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      if (!touch) anchor.element.focus({ preventScroll: true });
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
  }, [anchor, label, onClose, refs.floating, touch]);

  return createPortal(
    <div className={`popup-surface popup-menu scroll-y scroll-isolated${className ? ` ${className}` : ""}`} ref={refs.setFloating}
      style={{ ...floatingStyles, opacity: isPositioned ? undefined : 0 }}
      role={label ? "dialog" : "menu"} aria-label={label} tabIndex={label ? -1 : undefined} onKeyDown={onKeyDown}
      onMouseDown={touch ? preserveEditorFocus : undefined}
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
