import type { IDockviewPanelProps } from "dockview-react";
import { X } from "lucide-react";
import { Component, createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { EmbeddedContentPress } from "./api";
import { useWindowCommandScope, WindowCommandsContext } from "./commands";
import { WindowFileIntake } from "./fileIntake";
import { isWindowInputTarget } from "./inputTarget";
import { OverlayBoundary } from "../design/overlay";
import { IconButton } from "../design/Button";
import type { WorkspaceStore } from "../workspaces";
import type { WindowPlacement } from "./configuration";
import type { WorkspaceFocus } from "../workspace/focus";
import { alignRetainedPanel } from "../workspace/retainedPanelLayout";
import type { WindowAttention } from "./attention";
import type { WindowRegistry } from "./registry";

interface WorkspaceWindows {
  workspaceId: string;
  focus: WorkspaceFocus;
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

const passiveTitle = () => () => {};
const modifierKeys = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "Fn", "FnLock"]);

export function useWindow(windowId: string | undefined) {
  const { store, workspaceId, registry } = useWorkspaceWindows();
  const record = useSyncExternalStore(store.subscribe, () => windowId ? store.getWindow(workspaceId, windowId) : undefined);
  const resolved = useMemo(() => registry.resolve(record), [registry, record]);
  useSyncExternalStore(resolved?.subscribeTitle ?? passiveTitle, () => resolved?.title);
  return resolved;
}

export function WindowHost({ api }: IDockviewPanelProps) {
  const { store, workspaceId, focus, attention } = useWorkspaceWindows();
  const host = useRef<HTMLDivElement>(null);
  const window = useWindow(api.id);
  const [saveError, setSaveError] = useState<string>();
  const subscribeToVisibility = useCallback((change: () => void) => {
    const visibility = api.onDidVisibilityChange(change);
    return () => visibility.dispose();
  }, [api]);
  const isVisible = useSyncExternalStore(subscribeToVisibility, () => api.isVisible);
  const isActive = useSyncExternalStore(focus.subscribe, () => focus.getActiveTabId() === api.id);
  const commands = useWindowCommandScope(host, isActive && isVisible);
  const attentionView = useSyncExternalStore(attention.subscribe, () => attention.get(api.id));
  useLayoutEffect(() => {
    if (!isActive || !isVisible || !attentionView.count) return;
    function acknowledgeInput(event: Event) {
      if (event instanceof KeyboardEvent && modifierKeys.has(event.key)) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest('dialog, [role="dialog"], [role="menu"], [inert]')) return;
      if (isWindowInputTarget(host.current, target)) attention.acknowledge(api.id);
    }
    // Pane input can start on the selected tab or document before the editor takes focus.
    const controller = new AbortController();
    for (const type of ["keydown", "input", "paste"]) {
      document.addEventListener(type, acknowledgeInput, { capture: true, signal: controller.signal });
    }
    return () => controller.abort();
  }, [api.id, attention, attentionView.count, isActive, isVisible]);
  useLayoutEffect(() => {
    if (!isVisible || !isActive) return;
    return () => attention.finishFlash(api.id);
  }, [attention, api.id, isVisible, isActive]);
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
    if (isVisible) alignRetainedPanel(api.group);
  }, [api, isVisible]);
  const title = window?.title;

  useLayoutEffect(() => {
    if (title !== undefined && api.title !== title) api.setTitle(title);
  }, [api, title]);

  if (!window) return <UnavailableWindow />;
  return (
    <div ref={host} className="window-host" data-panel-id={api.id} tabIndex={-1} onPointerDownCapture={event => {
      if (event.isPrimary && event.button === 0 && event.currentTarget.contains(event.target as Node)) activatePane();
    }} onClickCapture={event => {
      if (event.button === 0 && event.currentTarget.contains(event.target as Node)) attention.acknowledge(api.id);
    }}>
      <WindowBoundary>
        <OverlayBoundary value={() => api.group.element}>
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
        </OverlayBoundary>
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
