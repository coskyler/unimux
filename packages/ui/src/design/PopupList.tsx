import { Check, TriangleAlert } from "lucide-react";
import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "./Button";
import { Input } from "./Input";
import { PopupRow } from "./PopupRow";
import { searchPopupItems } from "./popupSearch";
import { TouchControls } from "./touch";
import { Tooltip } from "./Tooltip";

export type PopupItem = {
  id: string; name: string; leading?: ReactNode; group?: string; groupId?: string; groupIcon?: ReactNode; description?: string; caution?: true;
  /** Rich content for the row. The plain name remains searchable. */
  label?: ReactNode;
  /** Click or Right opens a child list. Enter still picks this item. */
  open?(): void;
};

export function PopupList({ title, items, selected, multiple, onPick, onDismiss, empty, pageSize }: {
  title?: string;
  items: readonly PopupItem[];
  selected?: readonly string[];
  multiple?: boolean;
  onPick(id: string): void;
  onDismiss?(): void;
  empty?: string;
  pageSize?: number;
}) {
  const touch = useContext(TouchControls);
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string>();
  const [limit, setLimit] = useState(pageSize);
  const shown = searchPopupItems(items, query);
  // An item can move while the menu is open, for example when a chat finishes.
  const active = activeId === undefined ? 0 : Math.max(0, shown.findIndex(item => item.id === activeId));
  const highlight = !touch || activeId !== undefined || query.length > 0;
  const visible = limit ? shown.slice(0, Math.max(active + 1, limit)) : shown;

  useLayoutEffect(() => {
    // Search can temporarily borrow the software keyboard, including in a nested picker.
    if (!touch) return;
    const editor = touch.activeEditor();
    const search = field.current;
    if (!editor || !search) return;
    return () => {
      if (touch.activeEditor() === search && editor.isConnected) editor.focus({ preventScroll: true });
    };
  }, [touch]);

  useLayoutEffect(() => {
    const menu = list.current?.closest(".popup-menu");
    if (!menu || !pageSize || visible.length === shown.length) return;
    const scroll = () => {
      if (menu.scrollHeight - menu.scrollTop - menu.clientHeight < 300) setLimit(visible.length + pageSize);
    };
    menu.addEventListener("scroll", scroll);
    return () => menu.removeEventListener("scroll", scroll);
  }, [pageSize, visible.length, shown.length]);

  useLayoutEffect(() => {
    const current = list.current?.querySelector<HTMLButtonElement>("[data-active]");
    if (!query || document.activeElement !== field.current) current?.focus({ preventScroll: true });
    if (active || query) current?.scrollIntoView({ block: "nearest" });
    else list.current?.closest(".popup-menu")?.scrollTo(0, 0);
  }, [active, highlight, query]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const editing = event.target === field.current;
    if (onDismiss && (event.key === "Escape" || event.key === "Tab")) {
      if (event.key === "Escape") event.preventDefault();
      event.stopPropagation();
      onDismiss();
      return;
    }
    const item = shown[active];
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (editing || query) {
        event.stopPropagation();
      } else if (event.key === "ArrowRight" && item?.open) {
        event.preventDefault();
        event.stopPropagation();
        item.open();
      }
      return;
    }
    if (event.key === "Enter") {
      event.stopPropagation();
      if (editing || item?.open) {
        event.preventDefault();
        if (item) onPick(item.id);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || (!editing && (event.key === "Home" || event.key === "End"))) {
      event.preventDefault();
      event.stopPropagation();
      if (!shown.length) return;
      const next = event.key === "Home" ? 0 : event.key === "End" ? shown.length - 1 :
        (active + shown.length + (event.key === "ArrowDown" ? 1 : -1)) % shown.length;
      setActiveId(shown[next]!.id);
      return;
    }
    // Redirect the first character before native insertion so composition and undo still work.
    if (!editing && !event.metaKey && (!event.ctrlKey || event.getModifierState("AltGraph")) &&
        (Array.from(event.key).length === 1 || event.key === "Dead" || event.key === "Process")) {
      field.current?.focus({ preventScroll: true });
    }
  }

  return <div className="popup-list" onKeyDown={navigate}>
    {items.length > 0 && <Input ref={field} tabIndex={-1} className="popup-search" aria-label={title ? `Search ${title.toLowerCase()}` : "Search actions"}
      placeholder="Search…" value={query} aria-controls={id} aria-activedescendant={highlight && shown.length ? `${id}-${active}` : undefined}
      onChange={event => { setQuery(event.currentTarget.value); setActiveId(undefined); }} />}
    <div id={id} ref={list} role={title ? "menu" : undefined} aria-label={title}>
      {visible.map((item, i) => <div key={item.id}>
        {item.group && (item.groupId ?? item.group) !== (shown[i-1]?.groupId ?? shown[i-1]?.group) && <div className="choice-group">{item.groupIcon}{item.group}</div>}
        <Tooltip content={item.description}>
          <Button variant="ghost" id={`${id}-${i}`} data-active={highlight && active === i || undefined}
            role={!selected ? "menuitem" : multiple ? "menuitemcheckbox" : "menuitemradio"}
            aria-checked={selected?.includes(item.id)} tabIndex={title && active === i ? 0 : -1}
            className="popup-action" onFocus={() => setActiveId(item.id)} onClick={item.open ?? (() => onPick(item.id))}>
            <PopupRow leading={item.leading} label={item.label ?? item.name} trailing={<>
              {item.caution && <TriangleAlert size={13} aria-hidden="true" />}
              {selected?.includes(item.id) && <Check size={13} aria-hidden="true" />}
            </>} />
          </Button>
        </Tooltip>
      </div>)}
    </div>
    {!shown.length && <div className="choice-group" role="status">{empty ?? "No matching choices"}</div>}
  </div>;
}
