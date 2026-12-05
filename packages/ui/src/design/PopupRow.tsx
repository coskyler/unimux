import type { ReactNode } from "react";

export function PopupRow({ label, trailing, className }: { label: ReactNode; trailing?: ReactNode; className?: string }) {
  return (
    <span className={className ? "popup-row " + className : "popup-row"}>
      <span className="popup-row-label">{label}</span>
      {trailing}
    </span>
  );
}
