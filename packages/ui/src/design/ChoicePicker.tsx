import { Tooltip } from "./Tooltip";
import { ArrowLeft, Check, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./Button";
import { Input } from "./Input";
import { PopupSurface, type PopupAnchor } from "./PopupMenu";
import { PopupRow } from "./PopupRow";

export type Choice = { id: string; name: string; leading?: ReactNode; group?: string; description?: string; caution?: true };
export function above(element: HTMLElement): PopupAnchor {
  const rect = element.getBoundingClientRect();
  return { element, x: rect.left, y: rect.top - 4, placement: "above" };
}

export function ChoicePicker({ title, anchor, choices, selected, multiple, searchable, onPick, onClose, empty, back }: {
  title: string; anchor: PopupAnchor; choices: Choice[]; selected: string[];
  multiple?: boolean; searchable?: boolean; empty?: string;
  back?: { label: string; current: string; run(): void };
  onPick(id: string): void; onClose(): void;
}) {
  const [search, setSearch] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const shown = choices.filter(c => (c.name + " " + (c.group ?? "")).toLowerCase().includes(search.trim().toLowerCase()));
  useLayoutEffect(() => {
    const field = body.current?.querySelector<HTMLElement>("input") ??
      body.current?.querySelector<HTMLElement>("[aria-checked=true]") ?? body.current?.querySelector("button");
    field?.focus({ preventScroll: true });
  }, []);
  return <PopupSurface anchor={anchor} label={title} onClose={onClose} className="choice-picker">
    <div ref={body} onKeyDown={e => {
      const rows = Array.from(body.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      if (!rows.length || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      e.preventDefault();
      const i = rows.indexOf(document.activeElement as HTMLButtonElement);
      rows[(i + rows.length + (e.key === "ArrowDown" ? 1 : i < 0 ? 0 : -1)) % rows.length]?.focus();
    }}>
      {back && <Button className="choice-back" variant="ghost" aria-label={back.label} onClick={back.run}>
        <ArrowLeft size={13} aria-hidden="true" /> {back.current}
      </Button>}
      {searchable && <Input aria-label={`Search ${title.toLowerCase()}`} placeholder="Search models…" value={search}
        onChange={e => setSearch(e.currentTarget.value)} />}
      <div role="menu" aria-label={title}>
        {shown.map((choice, i) => <div key={choice.id}>
          {choice.group && choice.group !== shown[i-1]?.group && <div className="choice-group">{choice.group}</div>}
          <Tooltip content={choice.description}>
            <Button variant="ghost" role={multiple ? "menuitemcheckbox" : "menuitemradio"} aria-checked={selected.includes(choice.id)}
              className="popup-action" onClick={() => onPick(choice.id)}>
              <PopupRow leading={choice.leading} label={choice.name} trailing={<>
                {choice.caution && <TriangleAlert size={13} aria-hidden="true" />}
                {selected.includes(choice.id) && <Check size={13} aria-hidden="true" />}
              </>} />
            </Button>
          </Tooltip>
        </div>)}
      </div>
      {!shown.length && <div className="choice-group">{empty ?? "No matching choices"}</div>}
    </div>
  </PopupSurface>;
}
