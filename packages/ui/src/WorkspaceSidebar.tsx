import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { Button } from "./design/Button";
import { Input } from "./design/Input";
import { PopupMenu, type PopupAnchor } from "./design/PopupMenu";
import { WorkspaceIndicators } from "./workspace/WorkspaceIndicators";
import type { Workspace, WorkspaceShell } from "./workspaces";

export function WorkspaceSidebar({
  workingCounts, noticeCounts, workspaces, activeId, visible, moving, editingId, onEdit, onRename, onSelect, ref,
}: {
  workingCounts: ReadonlyMap<string, number>;
  noticeCounts: ReadonlyMap<string, number>;
  ref: RefObject<HTMLElement | null>;
  workspaces: Workspace[];
  activeId: WorkspaceShell["activeId"];
  visible: boolean;
  moving: boolean;
  editingId: string | undefined;
  onEdit(id: string | undefined): void;
  onRename(id: string, name: string): void;
  onSelect(id: string): void;
}) {
  const [menu, setMenu] = useState<{ id: string; anchor: PopupAnchor }>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | undefined>(undefined);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const menuId = menu?.id;
  const menuOpen = !!menu && visible && !moving && workspaces.some(({ id }) => id === menuId);

  useLayoutEffect(() => {
    if (!visible || moving) closeMenu();
  }, [closeMenu, moving, visible]);

  useLayoutEffect(() => {
    const id = restoreFocus.current;
    if (editingId || !id) return;
    buttons.current.get(id)?.focus({ preventScroll: true });
    restoreFocus.current = undefined;
  }, [editingId]);

  function showMenu(id: string, event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    const x = event.clientX || rect.left;
    const y = event.clientY || rect.bottom;
    setMenu({ id, anchor: { element, x, y } });
  }

  function workspaceKey(id: string, event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const element = event.currentTarget;
      const rect = element.getBoundingClientRect();
      setMenu({ id, anchor: { element, x: rect.left, y: rect.bottom } });
    }
  }

  return (
    <aside ref={ref} id="workspace-sidebar" className="sidebar" aria-label="Workspace sidebar" hidden={!visible}>
      <nav aria-label="Workspaces" className="workspace-list scroll-y scroll-isolated">
        {workspaces.map((workspace) => {
          const selected = workspace.id === activeId;
          const open = selected || workspace.open === true;
          const working = workingCounts.get(workspace.id) ?? 0;
          const count = noticeCounts.get(workspace.id) ?? 0;
          const notices = count > 0 ? `${count} unread ${count === 1 ? "notice" : "notices"}` : undefined;
          const badge = visible && <WorkspaceIndicators working={working} notices={count} />;
          return (
            <div className="workspace-row" key={workspace.id} data-selected={selected} data-open={open}>
              {editingId === workspace.id ? (
                <div className="workspace-editor">
                  <WorkspaceNameInput
                    name={workspace.name}
                    canFocus={visible && !moving}
                    onFinish={(name, returnFocus) => {
                      if (returnFocus) restoreFocus.current = workspace.id;
                      onEdit(undefined);
                      if (name !== undefined) onRename(workspace.id, name);
                    }}
                  />
                  {badge}
                </div>
              ) : (
                <Button
                  ref={(button) => {
                    if (button) buttons.current.set(workspace.id, button);
                    else buttons.current.delete(workspace.id);
                  }}
                  variant="ghost"
                  className="workspace-link"
                  aria-current={selected ? "page" : undefined}
                  aria-description={[open && !selected && "Open in another window", working > 0 && `${working} working ${working === 1 ? "agent" : "agents"}`, notices].filter(Boolean).join(". ") || undefined}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen && menuId === workspace.id}
                  onClick={() => onSelect(workspace.id)}
                  onContextMenu={(event) => showMenu(workspace.id, event)}
                  onKeyDown={(event) => workspaceKey(workspace.id, event)}
                >
                  <span>{workspace.name}</span>
                  {badge}
                </Button>
              )}
            </div>
          );
        })}
      </nav>
      {menuOpen && menu && (
        <PopupMenu
          anchor={menu.anchor}
          actions={[{ label: "Rename", run: () => onEdit(menu.id) }]}
          onClose={closeMenu}
        />
      )}
    </aside>
  );
}

function WorkspaceNameInput({ name, canFocus, onFinish }: {
  name: string;
  canFocus: boolean;
  onFinish(name: string | undefined, returnFocus: boolean): void;
}) {
  const [initial] = useState(name);
  const [draft, setDraft] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);

  useLayoutEffect(() => {
    if (!canFocus || !input.current) return;
    input.current.focus({ preventScroll: true });
    input.current.select();
  }, [canFocus]);

  function finish(save: boolean, returnFocus: boolean) {
    if (finished.current) return;
    finished.current = true;
    const next = draft.trim();
    onFinish(save && next && next !== initial && next !== name ? next : undefined, returnFocus);
  }

  return (
    <span className="workspace-name-field">
      <span aria-hidden="true">{draft}</span>
      <Input
        ref={input}
        variant="inline"
        aria-label="Workspace name"
        value={draft}
        maxLength={60}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => finish(true, false)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === "Enter", true);
        }}
      />
    </span>
  );
}
