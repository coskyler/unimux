import type { ReactNode } from "react";

export function PopupRow({ label, trailing, className, onClick }: { label: ReactNode; trailing?: ReactNode; className?: string; onClick?(): void }) {
  return (
    <span onClick={onClick} className={className ? "popup-row " + className : "popup-row"}>
      <span className="popup-row-label">{label}</span>
      {trailing}
    </span>
  );
}
