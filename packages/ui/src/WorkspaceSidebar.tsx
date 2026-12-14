import { closestCenter, DndContext, MouseSensor, TouchSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { Button } from "./design/Button";
import { Input } from "./design/Input";
import { PopupMenu, type PopupAnchor } from "./design/PopupMenu";
import { WorkspaceIndicators } from "./workspace/WorkspaceIndicators";
import type { Workspace, WorkspaceShell } from "./workspaces";

export function WorkspaceSidebar({
  workingCounts, noticeCounts, workspaces, activeId, visible, moving, editingId, onEdit, onRename, onReorder, onSelect, onOpenInNewWindow, ref,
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
  onReorder(id: string, targetId: string): void;
  onSelect(id: string): void;
  onOpenInNewWindow?(id: string): void;
}) {
  const [menu, setMenu] = useState<{ id: string; anchor: PopupAnchor }>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | undefined>(undefined);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const menuId = menu?.id;
  const menuWorkspace = menu && visible && !moving ? workspaces.find(({ id }) => id === menuId) : undefined;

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
      <WorkspaceList workspaces={workspaces} disabled={!visible || moving || workspaces.length < 2} onReorder={onReorder}>
        {workspaces.map((workspace) => {
          const selected = workspace.id === activeId;
          const open = selected || workspace.open === true;
          const working = workingCounts.get(workspace.id) ?? 0;
          const count = noticeCounts.get(workspace.id) ?? 0;
          const notices = count > 0 ? `${count} unread ${count === 1 ? "notice" : "notices"}` : undefined;
          const badge = visible && <WorkspaceIndicators working={working} notices={count} />;
          return (
            <WorkspaceRow key={workspace.id} id={workspace.id} selected={selected} open={open} editing={editingId === workspace.id}>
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
                  aria-expanded={menuWorkspace === workspace}
                  onClick={() => onSelect(workspace.id)}
                  onContextMenu={(event) => showMenu(workspace.id, event)}
                  onKeyDown={(event) => workspaceKey(workspace.id, event)}
                >
                  <span>{workspace.name}</span>
                  {badge}
                </Button>
              )}
            </WorkspaceRow>
          );
        })}
      </WorkspaceList>
      {menuWorkspace && menu && (
        <PopupMenu
          anchor={menu.anchor}
          actions={[
            { label: "Rename", run: () => onEdit(menu.id) },
            ...(onOpenInNewWindow ? [{
              label: menuWorkspace.open && menu.id !== activeId ? "Focus Window" : "Open in New Window",
              run: () => onOpenInNewWindow(menu.id),
            }] : []),
          ]}
          onClose={closeMenu}
        />
      )}
    </aside>
  );
}

function WorkspaceList({ workspaces, disabled, onReorder, children }: {
  workspaces: Workspace[];
  disabled: boolean;
  onReorder(id: string, targetId: string): void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 5 } }),
  );
  function position(id: string | number) {
    const index = workspaces.findIndex(workspace => workspace.id === id);
    return index < 0 ? undefined : `Position ${index + 1} of ${workspaces.length}`;
  }
  return (
    <DndContext
      sensors={sensors}
      modifiers={[restrictToVerticalAxis, restrictToFirstScrollableAncestor]}
      collisionDetection={closestCenter}
      accessibility={{ announcements: {
        onDragStart: ({ active }) => `Moving ${workspaces.find(workspace => workspace.id === active.id)?.name ?? "workspace"}`,
        onDragOver: ({ over }) => over ? position(over.id) : undefined,
        onDragEnd: ({ active, over }) => over && active.id !== over.id ? "Workspace moved" : "Workspace order unchanged",
        onDragCancel: () => "Workspace move cancelled",
      } }}
      onDragEnd={({ active, over }) => {
        if (!disabled && over && active.id !== over.id) onReorder(String(active.id), String(over.id));
      }}
    >
      <SortableContext items={workspaces} disabled={disabled} strategy={verticalListSortingStrategy}>
        <nav aria-label="Workspaces" className="workspace-list scroll-y scroll-isolated">{children}</nav>
      </SortableContext>
    </DndContext>
  );
}

function WorkspaceRow({ id, selected, open, editing, children }: {
  id: string;
  selected: boolean;
  open: boolean;
  editing: boolean;
  children: ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div ref={setNodeRef} className="workspace-row" data-selected={selected} data-open={open}
      data-dragging={isDragging || undefined}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      {...(editing ? undefined : listeners)}
    >
      {children}
    </div>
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
