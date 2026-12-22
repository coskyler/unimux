import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./Button";
import { PopupList, type PopupItem } from "./PopupList";
import { PopupSurface, type PopupAnchor } from "./PopupMenu";

export type Choice = PopupItem;

export function ChoicePicker({ title, anchor, choices, selected, multiple, onPick, onClose, empty, back }: {
  title: string; anchor: PopupAnchor; choices: Choice[]; selected?: string[];
  multiple?: boolean; empty?: string;
  back?: { label: string; current: ReactNode; run(): void };
  onPick(id: string): void; onClose(): void;
}) {
  return <PopupSurface anchor={anchor} label={title} onClose={onClose} className="choice-picker">
    {back && <Button className="choice-back" variant="ghost" aria-label={back.label} onClick={back.run}>
      <ArrowLeft size={13} aria-hidden="true" /> {back.current}
    </Button>}
    <PopupList title={title} items={choices} selected={selected} multiple={multiple} onPick={onPick} empty={empty}/>
  </PopupSurface>;
}
