import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PopupActions } from "./PopupActions";

export interface PopupAnchor {
  element: HTMLElement;
  x: number;
  y: number;
  placement?: "above";
}

export function PopupSurface({ anchor, children, onClose, className, label }: {
  anchor: PopupAnchor;
  children: ReactNode;
  onClose(): void;
  className?: string;
  label?: string;
}) {
  const popup = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = popup.current;
    if (!menu) return;
    const inset = 4;
    function position() {
      if (!menu) return;
      const { width, height } = menu.getBoundingClientRect();
      const top = anchor.placement === "above" ? anchor.y - height : anchor.y;
      menu.style.left = `${Math.max(inset, Math.min(anchor.x, window.innerWidth - width - inset))}px`;
      menu.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - height - inset))}px`;
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(menu);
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
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", onClose);
      observer.disconnect();
    };
  }, [anchor, label, onClose]);

  return createPortal(
    <div className={`popup-surface popup-menu scroll-y scroll-isolated${className ? ` ${className}` : ""}`} ref={popup}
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
