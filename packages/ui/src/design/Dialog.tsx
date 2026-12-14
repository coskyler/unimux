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
  const heading = useRef<HTMLHeadingElement>(null);
  return <ModalDialog className="dialog scroll-y scroll-isolated" aria-labelledby={titleId}
    aria-describedby={typeof description === "string" && description ? descriptionId : undefined}
    onDismiss={onDismiss} initialFocus={heading} focusFallback={focusFallback}>
      <header className="dialog-header" data-title-align={titleAlign}>
        <div>
          <h2 id={titleId} ref={heading} tabIndex={-1}>{title}</h2>
          {description && <div className="dialog-description" id={descriptionId}>{description}</div>}
        </div>
        <IconButton aria-label="Close dialog" onClick={onDismiss}><X size={15} /></IconButton>
      </header>
      {children && <div className="dialog-body">{children}</div>}
      <footer className="dialog-actions">
        {leadingAction && <div className="dialog-leading-action">{leadingAction}</div>}
        {actions}
      </footer>
  </ModalDialog>;
}

export function ModalDialog({ onDismiss, initialFocus, focusFallback, onKeyDown, ...props }: React.ComponentPropsWithoutRef<"dialog"> & {
  onDismiss(): void;
  initialFocus?: RefObject<HTMLElement | null>;
  focusFallback?: RefObject<HTMLElement | null>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    element.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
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
  }, [focusFallback, initialFocus]);

  function cycleFocus(event: KeyboardEvent<HTMLDialogElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    const elements = event.currentTarget.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, summary, video[controls], [contenteditable=true], [tabindex]",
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
    <dialog {...props} ref={dialog} onKeyDown={cycleFocus}
      onCancel={event => { event.preventDefault(); onDismiss(); }}/>,
    document.body,
  );
}
