import {
  DockviewReact,
  themeDark,
  type DockviewReadyEvent,
  type GetTabContextMenuItemsParams,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type ReactContextMenuItemConfig,
} from "dockview-react";
import { Grip, Plus, X } from "lucide-react";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { OverlayBoundary } from "./design/overlay";
import { Tooltip } from "./design/Tooltip";
import { IconButton } from "./design/Button";
import { clearTextSelection } from "./selection";
import { PopupActions } from "./design/PopupActions";
import { PopupRow } from "./design/PopupRow";
import type { WorkspaceFocus } from "./workspace/focus";
import { alignRetainedPanel } from "./workspace/retainedPanelLayout";
import type { WindowAttention } from "./windows/attention";
import type { WindowConfiguration, WindowPlacement } from "./windows/configuration";
import { WindowHost, WorkspaceWindowsContext, useWindow, useWorkspaceWindows } from "./windows/WindowHost";
import { WINDOW_HOST_COMPONENT, createWorkspaceDock, type WorkspaceCommands } from "./workspaceDock";
import type { WorkspaceStore } from "./workspaces";
import type { MovePane } from "./workspaceHost";

const panels = { [WINDOW_HOST_COMPONENT]: WindowHost };
const workspaceTheme = {
  ...themeDark,
  name: "unimux",
  className: "dockview-theme-dark unimux-dock-theme",
  dndTabIndicator: "line",
  gap: 1,
} as const;
const workspaceStyle: CSSProperties & { "--workspace-divider-width": string } = {
  "--workspace-divider-width": `${workspaceTheme.gap}px`,
};
const splitActions = [
  { label: "Split right", placement: "right" },
  { label: "Split down", placement: "below" },
] as const;
export function WorkspaceBoard({
  workspaceId, focus, store, windows, attention, onReady, onCloseLastTab, detachPane, runAction,
}: {
  workspaceId: string;
  focus: WorkspaceFocus;
  store: WorkspaceStore;
  windows: WindowConfiguration;
  attention: WindowAttention;
  onReady(commands: WorkspaceCommands): void;
  onCloseLastTab(id: string): void;
  detachPane?: MovePane;
  runAction(action: () => Promise<unknown>): void;
}) {
  const boardRef = useRef<HTMLElement>(null);
  const [dock, setDock] = useState<ReturnType<typeof createWorkspaceDock>>();
  const api = dock?.api;
  useLayoutEffect(() => {
    if (!dock) return;
    const { api, recordVisit } = dock;
    recordVisit();
    let previous = api.activePanel?.view.content.element;
    const change = api.onDidActivePanelChange(({ panel }) => {
      recordVisit();
      focus.changed();
      const next = panel?.view.content.element;
      if (previous && previous !== next) clearTextSelection(previous);
      previous = next;
    });
    return () => {
      change.dispose();
      if (previous) clearTextSelection(previous);
    };
  }, [dock, focus]);
  const handleReady = useCallback(({ api }: DockviewReadyEvent) => {
    const workspaceDock = createWorkspaceDock(api, workspaceId, store, windows, onCloseLastTab);
    setDock(workspaceDock);
    onReady(workspaceDock);
  }, [onCloseLastTab, onReady, store, windows, workspaceId]);

  const openDefault = useCallback((placement?: WindowPlacement) => dock?.openDefault(placement), [dock]);
  const movePane = useMemo(() => dock && detachPane
    ? (groupId: string) => runAction(() => dock.detach(groupId, detachPane))
    : undefined, [dock, detachPane, runAction]);
  const windowContext = useMemo(() => ({
    workspaceId,
    focus,
    attention,
    store,
    registry: windows.registry,
    openDefault,
    close: (windowId: string) => dock?.close(windowId),
  }), [attention, dock, openDefault, store, windows.registry, workspaceId, focus]);
  const getTabContextMenuItems = useCallback((params: GetTabContextMenuItemsParams) => tabMenu(params, openDefault, movePane), [openDefault, movePane]);

  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!board || !api) return;

    let lastWidth = 0;
    let lastHeight = 0;
    const layout = (width: number, height: number) => {
      if (width <= 0 || height <= 0 || (width === lastWidth && height === lastHeight)) return;
      lastWidth = width;
      lastHeight = height;
      api.layout(width, height);
      api.groups.forEach(alignRetainedPanel);
    };

    layout(board.clientWidth, board.clientHeight);
    // The CSS grid sizes the board independently of its panes, so resizing
    // Dockview here can finish before paint without resizing the observed box.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { contentRect } = entry;
      layout(Math.round(contentRect.width), Math.round(contentRect.height));
    });
    observer.observe(board);
    return () => observer.disconnect();
  }, [api]);

  useEffect(() => {
    if (!dock) return;
    const { api, capture } = dock;
    capture();
    const layout = api.onDidLayoutChange(capture);
    return () => layout.dispose();
  }, [dock]);

  return (
    <main
      ref={boardRef}
      className="workspace-board"
      style={workspaceStyle}
      aria-label="Workspace layout"
      onPointerDownCapture={event => {
        if (event.button === 0 && event.isPrimary && event.target instanceof Element && event.target.closest(".dv-sash")) {
          event.preventDefault();
        }
      }}
      onKeyDownCapture={(event) => {
        const tab = event.target;
        if (dock && tab instanceof HTMLElement && tab.matches('[role="tab"]') && (event.key === "Delete" || event.key === "Backspace")) {
          const id = tab.dataset.tabPanelId;
          if (!id) return;
          event.preventDefault();
          event.stopPropagation();
          dock.close(id);
          return;
        }
        openFocusedTabMenu(event);
      }}
    >
      <WorkspaceWindowsContext.Provider value={windowContext}>
        <DockviewReact
          className="unimux-dock"
          theme={workspaceTheme}
          components={panels}
          defaultTabComponent={Tab}
          rightHeaderActionsComponent={PaneActions}
          groupDragGhostComponent={PaneDragGhost}
          getTabContextMenuItems={getTabContextMenuItems}
          watermarkComponent={EmptyWorkspaceTransition}
          disableAutoResizing
          disableFloatingGroups
          onReady={handleReady}
        />
      </WorkspaceWindowsContext.Provider>
    </main>
  );
}

function openFocusedTabMenu(event: ReactKeyboardEvent<HTMLElement>) {
  const tab = event.target;
  if (!(tab instanceof HTMLElement) || tab.getAttribute("role") !== "tab") return;
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;

  event.preventDefault();
  const rect = tab.getBoundingClientRect();
  tab.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: rect.left,
    clientY: rect.bottom,
  }));
}

function tabMenu(
  { group, event }: GetTabContextMenuItemsParams,
  openDefault: (placement: WindowPlacement) => void,
  movePane?: (groupId: string) => void,
): ReactContextMenuItemConfig[] {
  const tab = event.target instanceof Element ? event.target.closest<HTMLElement>('[role="tab"]') : null;
  const actions: { label: string; run: () => void }[] = splitActions.map(({ label, placement }) => ({
    label, run: () => openDefault({ groupId: group.id, direction: placement }),
  }));
  if (movePane) actions.push({ label: "Move Pane to New Window", run: () => movePane(group.id) });
  return [{
    component: ({ close }) => (
      <PopupActions
        actions={actions}
        onSelect={close}
        onDismiss={() => {
          close();
          tab?.focus({ preventScroll: true });
        }}
      />
    ),
  }];
}

function TabTitle({ title }: { title: string }) {
  const label = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = label.current!;
    const measure = () => setClipped(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [title]);
  return <Tooltip content={clipped ? title : undefined} placement="bottom">
    <span ref={label} className="pane-tab-title">{title}</span>
  </Tooltip>;
}

function Tab({ api, tabLocation }: IDockviewPanelHeaderProps) {
  const { close, attention } = useWorkspaceWindows();
  const count = useSyncExternalStore(attention.subscribe, () => attention.get(api.id).count);
  const header = useRef<HTMLDivElement>(null);
  const description = count > 0 ? `${count} unread ${count === 1 ? "notice" : "notices"}` : undefined;
  useLayoutEffect(() => {
    const tab = header.current?.closest<HTMLElement>('[role="tab"]');
    const strip = tab?.closest('[role="tablist"]');
    if (!tab || !strip || !description) return;
    tab.setAttribute("aria-description", description);
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) tab.toggleAttribute("data-clipped-notice", entry.intersectionRatio < 1);
    }, { root: strip, threshold: 1 });
    observer.observe(tab);
    return () => {
      observer.disconnect();
      tab.removeAttribute("aria-description");
      tab.removeAttribute("data-clipped-notice");
    };
  }, [description, tabLocation, api]);
  const title = useWindow(api.id)?.title ?? api.title ?? "Unavailable tab";
  const acknowledge = () => attention.acknowledge(api.id);
  const closeButton = (
    <IconButton
      className="tab-close"
      aria-label={`Close ${title}`}
      onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onClick={(event) => {
        event.stopPropagation();
        close(api.id);
      }}
    >
      <X size={12} />
    </IconButton>
  );
  const label = <>{title}{description && <span className="sr-only">, {description}</span>}</>;
  if (tabLocation === "headerOverflow") return <PopupRow onClick={acknowledge} label={label} trailing={closeButton} className={count ? "tab-unread" : undefined} />;
  return (
    <div className="pane-tab" data-panel-id={api.id} ref={header} data-unread={count > 0 || undefined}
      onPointerDown={event => { if (event.button === 0) acknowledge(); }}>
      <OverlayBoundary value={() => api.group.element}><TabTitle title={title}/></OverlayBoundary>
      {closeButton}
    </div>
  );
}

function PaneActions({ group, activePanel }: IDockviewHeaderActionsProps) {
  const { openDefault } = useWorkspaceWindows();
  const activeTitle = useWindow(activePanel?.id)?.title ?? activePanel?.title ?? "pane";
  return (
    <div className="pane-actions">
      <IconButton aria-label={`New tab in ${activeTitle} pane`}
        onClick={() => openDefault({ groupId: group.id })}>
        <Plus size={13} />
      </IconButton>
    </div>
  );
}

function PaneDragGhost({ group }: { group: { panels: readonly unknown[] } }) {
  return <div className="pane-drag-ghost"><Grip size={14} />{group.panels.length} {group.panels.length === 1 ? "tab" : "tabs"}</div>;
}

function EmptyWorkspaceTransition() {
  return null;
}
