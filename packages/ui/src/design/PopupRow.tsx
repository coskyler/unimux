import type { ReactNode } from "react";

export function PopupRow({ label, trailing }: { label: string; trailing?: ReactNode }) {
  return (
    <span className="popup-row">
      <span className="popup-row-label">{label}</span>
      {trailing}
    </span>
  );
}
