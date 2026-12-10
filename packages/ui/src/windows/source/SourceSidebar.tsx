import { useRef, useState, type ReactNode } from "react";

export function SourceSidebar({ width, initialWidth, onResize, children }: {
  width?: number; initialWidth?: number; onResize(width: number): void; children: ReactNode;
}) {
  const sidebar = useRef<HTMLElement>(null);
  const dragOffset = useRef(0);
  const [dragWidth, setDragWidth] = useState<number>();

  return <>
    <aside ref={sidebar} aria-label="File sidebar" style={{ width: dragWidth ?? width ?? initialWidth }}>{children}</aside>
    <div className="source-divider" role="separator" aria-label="Resize file sidebar" aria-orientation="vertical"
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        dragOffset.current = event.clientX - sidebar.current!.getBoundingClientRect().width;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          setDragWidth(Math.max(0, event.clientX - dragOffset.current));
        }
      }}
      onPointerUp={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId) && dragWidth !== undefined) {
          onResize(sidebar.current!.getBoundingClientRect().width);
        }
      }}
      onLostPointerCapture={() => setDragWidth(undefined)}
    />
  </>;
}
