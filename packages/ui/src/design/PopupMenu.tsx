import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { PopupActions } from "./PopupActions";

export interface PopupAnchor {
  element: HTMLElement;
  x: number;
  y: number;
}

export function PopupMenu({ anchor, actions, onClose }: {
  anchor: PopupAnchor;
  actions: Parameters<typeof PopupActions>[0]["actions"];
  onClose(): void;
}) {
  const popup = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = popup.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    const inset = 4;
    menu.style.left = `${Math.max(inset, Math.min(anchor.x, window.innerWidth - width - inset))}px`;
    menu.style.top = `${Math.max(inset, Math.min(anchor.y, window.innerHeight - height - inset))}px`;

    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu?.contains(event.target)) onClose();
    }

    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div className="popup-surface popup-menu" role="menu" ref={popup}>
      <PopupActions
        actions={actions}
        onSelect={onClose}
        onDismiss={() => {
          onClose();
          anchor.element.focus({ preventScroll: true });
        }}
      />
    </div>,
    document.body,
  );
}
