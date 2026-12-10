import type { IDockviewPanelProps } from "dockview-react";
import { X } from "lucide-react";
import { Component, createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { EmbeddedContentPress } from "./api";
import { useWindowCommandScope, WindowCommandsContext } from "./commands";
import { WindowFileIntake } from "./fileIntake";
import { IconButton } from "../design/Button";
import type { WorkspaceStore } from "../workspaces";
import type { WindowPlacement } from "./configuration";
import type { WindowAttention } from "./attention";
import type { WindowRegistry } from "./registry";

interface WorkspaceWindows {
  workspaceId: string;
  windowFocused: boolean;
  attention: WindowAttention;
  store: WorkspaceStore;
  registry: WindowRegistry;
  openDefault(placement?: WindowPlacement): void;
  close(windowId: string): void;
}

export const WorkspaceWindowsContext = createContext<WorkspaceWindows | null>(null);

export function useWorkspaceWindows() {
  const windows = useContext(WorkspaceWindowsContext);
  if (!windows) throw new Error("Workspace window context is missing");
  return windows;
}

export function useWindow(windowId: string | undefined) {
  const { store, workspaceId, registry } = useWorkspaceWindows();
  const record = useSyncExternalStore(store.subscribe, () => windowId ? store.getWindow(workspaceId, windowId) : undefined);
  return useMemo(() => registry.resolve(record), [registry, record]);
}

export function WindowHost({ api, containerApi }: IDockviewPanelProps) {
  const { store, workspaceId, windowFocused, attention } = useWorkspaceWindows();
  const host = useRef<HTMLDivElement>(null);
  const window = useWindow(api.id);
  const staged = useSyncExternalStore(store.subscribe, store.isStaged);
  const [saveError, setSaveError] = useState<string>();
  const subscribeToVisibility = useCallback((change: () => void) => {
    const visibility = api.onDidVisibilityChange(change);
    return () => visibility.dispose();
  }, [api]);
  const isVisible = useSyncExternalStore(subscribeToVisibility, () => api.isVisible);
  const subscribeToActivation = useCallback((change: () => void) => {
    const panel = api.onDidActiveChange(change);
    const group = api.onDidGroupChange(change);
    const activeGroup = containerApi.onDidActiveGroupChange(change);
    return () => {
      panel.dispose();
      group.dispose();
      activeGroup.dispose();
    };
  }, [api, containerApi]);
  const selected = useSyncExternalStore(subscribeToActivation, () => api.isActive && api.isGroupActive);
  const isActive = windowFocused && selected;
  const commands = useWindowCommandScope(host, !staged && isActive && isVisible);
  const attentionView = useSyncExternalStore(attention.subscribe, () => attention.get(api.id));
  useLayoutEffect(() => {
    if (staged || !isVisible || !isActive) return;
    attention.focus(api.id, true);
    return () => attention.focus(api.id, false);
  }, [attention, api.id, staged, isVisible, isActive]);
  const activatePane = useCallback(() => {
    if (!api.isVisible || api.isGroupActive) return;
    api.setActive();
    const node = host.current;
    if (node && !node.contains(node.ownerDocument.activeElement)) node.focus({ preventScroll: true });
  }, [api]);
  const pressEmbeddedContent = useCallback(() => {
    if (!api.isVisible) return;
    activatePane();
    attention.acknowledge(api.id);
  }, [api, activatePane, attention]);
  useLayoutEffect(() => {
    if (staged || !isVisible || !window?.keepMounted) return;
    const overlay = host.current?.closest<HTMLElement>(".dv-render-overlay");
    const destination = document.getElementById(api.group.model.contentContainerId);
    if (!overlay || !destination || overlay.style.visibility !== "hidden") return;
    // Dockview positions retained panels on its next frame. A panel already in
    // its destination can be shown in the same paint that hides the outgoing tab.
    const from = overlay.getBoundingClientRect(), to = destination.getBoundingClientRect();
    if (to.width && to.height && from.x === to.x && from.y === to.y && from.width === to.width && from.height === to.height) {
      overlay.style.visibility = "";
    }
  }, [api, isVisible, staged, window?.keepMounted]);
  const title = window?.title;

  useLayoutEffect(() => {
    if (title !== undefined && api.title !== title) api.setTitle(title);
  }, [api, title]);

  if (staged) return null;
  if (!window) return <UnavailableWindow />;
  return (
    <div ref={host} className="window-host" data-panel-id={api.id} tabIndex={-1} onPointerDownCapture={event => {
      if (event.isPrimary && event.button === 0 && event.currentTarget.contains(event.target as Node)) activatePane();
    }} onClickCapture={event => {
      if (event.button === 0 && event.currentTarget.contains(event.target as Node)) attention.acknowledge(api.id);
    }}>
      <WindowBoundary>
        <WindowCommandsContext value={commands}>
          <WindowFileIntake visible={isVisible} active={isActive}>
            <EmbeddedContentPress value={pressEmbeddedContent}>{window.render({ windowId: api.id, isVisible, isActive, runTask: work => store.runTask(workspaceId, work) }, (update) => {
              try {
                store.updateWindow(workspaceId, api.id, update);
                return true;
              } catch (error) {
                setSaveError(error instanceof Error ? error.message : "Unable to save this tab's state.");
                return false;
              }
            })}</EmbeddedContentPress>
          </WindowFileIntake>
        </WindowCommandsContext>
        {saveError && (
          <div className="window-save-error">
            <p role="alert">{saveError}</p>
            <IconButton aria-label="Dismiss tab save error" onClick={() => setSaveError(undefined)}><X size={12} /></IconButton>
          </div>
        )}
      </WindowBoundary>
      {isVisible && attentionView.count > 0 && <div className="window-attention-ring" data-attention="unread" aria-hidden="true" />}
      {isVisible && attentionView.flash !== undefined && <div key={attentionView.flash} className="window-attention-ring" data-attention="flash" aria-hidden="true"
        onAnimationEnd={() => attention.finishFlash(api.id, attentionView.flash!)} />}
    </div>
  );
}

function UnavailableWindow() {
  return <p className="pane-content scroll-y scroll-isolated" role="status">Unable to open this tab.</p>;
}

class WindowBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <UnavailableWindow /> : this.props.children;
  }
}
