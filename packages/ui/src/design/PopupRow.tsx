import type { ReactNode } from "react";

export function PopupRow({ label, leading, trailing, className, onClick }: { label: ReactNode; leading?: ReactNode; trailing?: ReactNode; className?: string; onClick?(): void }) {
  return (
    <span onClick={onClick} className={className ? "popup-row " + className : "popup-row"}>
      {leading}
      <span className="popup-row-label">{label}</span>
      {trailing}
    </span>
  );
}
