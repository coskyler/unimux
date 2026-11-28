import {
  DockviewReact,
  themeDark,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewReadyEvent,
  type GetTabContextMenuItemsParams,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
  type ReactContextMenuItemConfig,
  type SerializedDockview,
} from "dockview-react";
import { Grip, Plus, X } from "lucide-react";
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Button, IconButton } from "./design/Button";
import { PopupActions } from "./design/PopupActions";
import { PopupRow } from "./design/PopupRow";
import { createLayoutId } from "./workspaces";
import type { Workspace } from "./workspaces";

type Placement = "within" | "right" | "below";
type TabContent = { detail: string };

const TAB_COMPONENT = "placeholder";
const panels = { [TAB_COMPONENT]: Placeholder };
const workspaceTheme = {
  ...themeDark,
  name: "unimux",
  className: "dockview-theme-dark unimux-dock-theme",
  gap: 1,
};
const workspaceStyle: CSSProperties & { "--workspace-divider-width": string } = {
  "--workspace-divider-width": `${workspaceTheme.gap}px`,
};
const splitActions = [
  { label: "Split right", placement: "right" },
  { label: "Split down", placement: "below" },
] as const;
const directions = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
} as const;

export function WorkspaceBoard({
  workspace, initialLayout, onLayoutChange, onReady,
}: {
  workspace: Workspace;
  initialLayout?: SerializedDockview;
  onLayoutChange(id: string, layout: SerializedDockview): void;
  onReady(id: string, api: DockviewApi): void;
}) {
  const boardRef = useRef<HTMLElement>(null);
  const [api, setApi] = useState<DockviewApi>();
  const handleReady = useCallback(({ api }: DockviewReadyEvent) => {
    if (initialLayout) {
      try {
        api.fromJSON(initialLayout);
      } catch {
        api.clear();
        seedWorkspace(api, workspace.id);
      }
    } else {
      seedWorkspace(api, workspace.id);
    }
    setApi(api);
    onReady(workspace.id, api);
  }, [initialLayout, onReady, workspace.id]);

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
    if (!api) return;
    function capture(api: DockviewApi) {
      onLayoutChange(workspace.id, api.toJSON());
    }
    capture(api);
    const layout = api.onDidLayoutChange(() => capture(api));
    const group = api.onDidActiveGroupChange(() => capture(api));
    const tab = api.onDidActivePanelChange(() => capture(api));
    return () => {
      layout.dispose();
      group.dispose();
      tab.dispose();
    };
  }, [api, onLayoutChange, workspace.id]);

  useEffect(() => {
    if (!api) return;
    function navigate(event: KeyboardEvent) {
      if (!api || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented ||
        document.querySelector("dialog[open]")) return;
      const pane = api.activeGroup;
      if (!pane) return;
      if (event.code in directions) {
        const direction = directions[event.code as keyof typeof directions];
        event.preventDefault();
        event.stopPropagation();
        const neighbor = api.adjacentGroupInDirection(pane, direction);
        neighbor?.activePanel?.api.setActive();
        neighbor?.focus();
      } else if (event.code === "BracketLeft" || event.code === "BracketRight") {
        if (!pane.panels.length) return;
        event.preventDefault();
        event.stopPropagation();
        const index = pane.panels.findIndex((panel) => panel.id === pane.activePanel?.id);
        const offset = event.code === "BracketLeft" ? -1 : 1;
        pane.panels[(index + offset + pane.panels.length) % pane.panels.length]?.api.setActive();
      }
    }
    // Modified arrow keys are app shortcuts. Dockview retains plain arrow
    // handling for keyboard focus within individual tab bars.
    window.addEventListener("keydown", navigate, true);
    return () => window.removeEventListener("keydown", navigate, true);
  }, [api]);

  return (
    <main
      ref={boardRef}
      className="workspace-board"
      style={workspaceStyle}
      aria-label="Workspace layout"
      onKeyDownCapture={openFocusedTabMenu}
    >
      <DockviewReact
        className="unimux-dock"
        theme={workspaceTheme}
        components={panels}
        defaultTabComponent={Tab}
        rightHeaderActionsComponent={PaneActions}
        groupDragGhostComponent={PaneDragGhost}
        getTabContextMenuItems={tabMenu}
        watermarkComponent={EmptyWorkspace}
        disableAutoResizing
        disableFloatingGroups
        onReady={handleReady}
      />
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

function tabMenu({ api, group, event }: GetTabContextMenuItemsParams): ReactContextMenuItemConfig[] {
  const tab = event.target instanceof Element ? event.target.closest<HTMLElement>('[role="tab"]') : null;
  const actions = splitActions.map(({ label, placement }) => ({ label, run: () => addTab(api, group, placement) }));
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

function Tab({ api, tabLocation }: IDockviewPanelHeaderProps) {
  const title = api.title ?? "New tab";
  const closeButton = (
    <IconButton
      className="tab-close"
      aria-label={`Close ${title}`}
      title={`Close ${title}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        api.close();
      }}
    >
      <X size={12} />
    </IconButton>
  );
  if (tabLocation === "headerOverflow") return <PopupRow label={title} trailing={closeButton} />;
  return (
    <div className="pane-tab">
      <span className="pane-tab-title">{title}</span>
      {closeButton}
    </div>
  );
}

function PaneActions({ containerApi, group, activePanel }: IDockviewHeaderActionsProps) {
  const actions = useRef<HTMLDivElement>(null);
  const activeTitle = activePanel?.title ?? "pane";
  useLayoutEffect(() => {
    // Dockview gives the empty part of the tab strip whole-group drag semantics.
    const grip = actions.current?.closest(".dv-tabs-and-actions-container")?.querySelector(".dv-void-container");
    grip?.setAttribute("title", `Drag pane containing ${activeTitle}`);
  }, [activeTitle]);
  return (
    <div ref={actions} className="pane-actions">
      <IconButton aria-label={`New tab in ${activeTitle} pane`} title="New tab in this pane"
        onClick={() => addTab(containerApi, group)}>
        <Plus size={13} />
      </IconButton>
    </div>
  );
}

function PaneDragGhost({ group }: { group: { panels: readonly unknown[] } }) {
  return <div className="pane-drag-ghost"><Grip size={14} />{group.panels.length} {group.panels.length === 1 ? "tab" : "tabs"}</div>;
}

function Placeholder({ api, params }: IDockviewPanelProps<TabContent>) {
  return <p className="pane-content" data-content={api.title}>{params?.detail ?? "Placeholder tab."}</p>;
}

function EmptyWorkspace({ containerApi }: IWatermarkPanelProps) {
  return (
    <div className="empty-workspace">
      <h2>Empty workspace</h2>
      <Button onClick={() => addTab(containerApi)}>
        <Plus size={15} /><span>Add a pane</span>
      </Button>
    </div>
  );
}

function addTab(api: DockviewApi, group = api.activeGroup, placement: Placement = "within") {
  let index = api.panels.length + 1;
  const titles = new Set(api.panels.map((panel) => panel.title));
  while (titles.has(`Tab ${index}`)) index++;
  return addPanel(api, `Tab ${index}`, "Placeholder tab.", group, placement);
}

function addPanel(api: DockviewApi, title: string, detail: string, group?: DockviewGroupPanel, placement: Placement = "within") {
  return api.addPanel<TabContent>({
    id: createLayoutId(),
    component: TAB_COMPONENT,
    title,
    params: { detail },
    minimumWidth: 150,
    minimumHeight: 88,
    position: group && { referenceGroup: group, direction: placement },
  });
}

function seedWorkspace(api: DockviewApi, id: string) {
  if (id !== "unimux") {
    addPanel(api, "New tab", "Placeholder tab.");
    return;
  }
  const layout = addPanel(api, "Layout", "Drag a tab to an edge to split, or into a tab bar to stack.");
  addPanel(api, "Notes", "A place for quick notes.", layout.group);
  const scratch = addPanel(api, "Scratchpad", "A spare pane for quick work.", layout.group, "right");
  addPanel(api, "Preview", "A separate pane for a future session.", scratch.group, "below");
  layout.api.setActive();
}
