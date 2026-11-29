import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { Button } from "./Button";
import { PopupRow } from "./PopupRow";

export function PopupActions({ actions, onDismiss, onSelect }: {
  actions: ReadonlyArray<{ label: string; run(): void }>;
  onDismiss(): void;
  onSelect(): void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { list.current?.querySelector("button")?.focus({ preventScroll: true }); }, []);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    if (event.key === "Enter") {
      // Let the button activate before the host popover can dismiss on Enter.
      event.stopPropagation();
      return;
    }

    const items = Array.from(event.currentTarget.querySelectorAll("button"));
    const current = items.findIndex((item) => item === event.target);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (current + 1) % items.length; break;
      case "ArrowUp": next = (current + items.length - 1) % items.length; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus({ preventScroll: true });
  }

  return (
    <div ref={list} onKeyDown={navigate}>
      {actions.map(({ label, run }) => (
        <Button
          key={label}
          variant="ghost"
          className="popup-action"
          role="menuitem"
          tabIndex={-1}
          onClick={() => {
            run();
            onSelect();
          }}
        >
          <PopupRow label={label} />
        </Button>
      ))}
    </div>
  );
}
