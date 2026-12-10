import { useEffect, useRef, type RefObject } from "react";
import "./resize.css";

/** The layout owns width and constraints; the divider owns a single pointer drag. */
export function ResizeDivider({ target, label, className, onPreview, onCommit }: {
  target: RefObject<HTMLElement | null>;
  label: string;
  className?: string;
  onPreview(width: number | undefined): void;
  onCommit(width: number): void;
}) {
  const drag = useRef<{ offset: number; moved: boolean }>(undefined);
  function reset() {
    drag.current = undefined;
    onPreview(undefined);
  }
  useEffect(() => () => {
    if (drag.current) onPreview(undefined);
  }, [onPreview]);

  return <div className={className ? `resize-divider ${className}` : "resize-divider"}
    role="separator" aria-label={label} aria-orientation="vertical"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || !target.current) return;
      event.preventDefault();
      drag.current = { offset: event.clientX - target.current.getBoundingClientRect().width, moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      drag.current.moved = true;
      onPreview(Math.max(0, event.clientX - drag.current.offset));
    }}
    onPointerUp={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      if (drag.current?.moved && target.current) onCommit(target.current.getBoundingClientRect().width);
      reset();
    }}
    onLostPointerCapture={reset}
  />;
}
