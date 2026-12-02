import { X } from "lucide-react";
import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./Button";

export function Dialog({ title, titleAlign = "start", description, children, leadingAction, actions, onDismiss, focusFallback }: {
  title: string;
  titleAlign?: "start" | "center";
  description?: ReactNode;
  children?: ReactNode;
  leadingAction?: ReactNode;
  actions: ReactNode;
  onDismiss(): void;
  focusFallback?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    heading.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      queueMicrotask(() => {
        if (document.querySelector("dialog[open]")) return;
        if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
          previous.focus({ preventScroll: true });
          if (document.activeElement === previous) return;
        }
        focusFallback?.current?.focus({ preventScroll: true });
      });
    };
  }, [focusFallback]);

  function cycleFocus(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    const elements = event.currentTarget.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, [contenteditable=true], [tabindex]",
    );
    const stops = Array.from(elements).filter((element) =>
      element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[inert]") &&
      element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible");
    event.preventDefault();
    if (!stops.length) return;
    const index = stops.findIndex((element) => element === document.activeElement);
    const next = event.shiftKey ? (index <= 0 ? stops.length - 1 : index - 1) : (index + 1) % stops.length;
    stops[next]?.focus();
  }

  return createPortal(
    <dialog ref={dialog} className="dialog scroll-y scroll-isolated" aria-labelledby={titleId}
      aria-describedby={typeof description === "string" && description ? descriptionId : undefined}
      onCancel={(event) => { event.preventDefault(); onDismiss(); }}
      onKeyDown={cycleFocus}>
      <header className="dialog-header" data-title-align={titleAlign}>
        <div>
          <h2 id={titleId} ref={heading} tabIndex={-1}>{title}</h2>
          {description && <div className="dialog-description" id={descriptionId}>{description}</div>}
        </div>
        <IconButton aria-label="Close dialog" title="Close" onClick={onDismiss}><X size={15} /></IconButton>
      </header>
      {children && <div className="dialog-body">{children}</div>}
      <footer className="dialog-actions">
        {leadingAction && <div className="dialog-leading-action">{leadingAction}</div>}
        {actions}
      </footer>
    </dialog>,
    document.body,
  );
}
