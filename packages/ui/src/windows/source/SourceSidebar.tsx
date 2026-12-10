import { useRef, useState, type ReactNode } from "react";
import { ResizeDivider } from "../../design/ResizeDivider";

export function SourceSidebar({ width, initialWidth, onResize, children }: {
  width?: number; initialWidth?: number; onResize(width: number): void; children: ReactNode;
}) {
  const sidebar = useRef<HTMLElement>(null);
  const [dragWidth, setDragWidth] = useState<number>();

  return <>
    <aside ref={sidebar} aria-label="File sidebar" style={{ width: dragWidth ?? width ?? initialWidth }}>{children}</aside>
    <ResizeDivider target={sidebar} label="Resize file sidebar" onPreview={setDragWidth} onCommit={onResize}/>
  </>;
}
