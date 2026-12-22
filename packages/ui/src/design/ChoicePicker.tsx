import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./Button";
import { PopupList, type PopupItem } from "./PopupList";
import { PopupSurface, type PopupAnchor } from "./PopupMenu";

export type Choice = PopupItem;

export function ChoicePicker({ title, anchor, choices, selected, multiple, onPick, onParent, onClose, empty, back, status, deferred }: {
  title: string; anchor: PopupAnchor; choices: Choice[]; selected?: string[];
  multiple?: boolean; empty?: string; status?: ReactNode; deferred?: boolean;
  back?: { label: string; current: ReactNode; icon?: ReactNode; run(): void };
  onPick(id: string): void; onParent?(): void; onClose(): void;
}) {
  return <PopupSurface anchor={anchor} label={title} onClose={onClose} className="choice-picker" deferred={deferred}
    onKeyDown={event => {
      if (!onParent || event.key !== "ArrowLeft" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onParent();
    }}>
    {back && <Button className="choice-back" variant="ghost" aria-label={back.label} onClick={back.run}>
      {back.icon ?? <ArrowLeft size={13} aria-hidden="true" />} {back.current}
    </Button>}
    {status}
    {(!status || choices.length > 0) &&
      <PopupList title={title} items={choices} selected={selected} multiple={multiple} onPick={onPick} empty={empty}/>}
  </PopupSurface>;
}
