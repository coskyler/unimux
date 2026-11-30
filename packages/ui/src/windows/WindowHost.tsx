import type { IDockviewPanelProps } from "dockview-react";
import { X } from "lucide-react";
import { Component, createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { IconButton } from "../design/Button";
import type { WorkspaceStore } from "../workspaces";
import type { WindowPlacement } from "./configuration";
import type { WindowRegistry } from "./registry";

interface WorkspaceWindows {
  workspaceId: string;
  windowFocused: boolean;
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
  const { store, workspaceId, windowFocused } = useWorkspaceWindows();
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
  const title = window?.title;

  useLayoutEffect(() => {
    if (title !== undefined && api.title !== title) api.setTitle(title);
  }, [api, title]);

  if (staged) return null;
  if (!window) return <UnavailableWindow />;
  return (
    <WindowBoundary>
      {window.render({ windowId: api.id, isVisible, isActive, runTask: work => store.runTask(workspaceId, work) }, (update) => {
        try {
          store.updateWindow(workspaceId, api.id, update);
          return true;
        } catch (error) {
          setSaveError(error instanceof Error ? error.message : "Unable to save this tab's state.");
          return false;
        }
      })}
      {saveError && (
        <div className="window-save-error">
          <p role="alert">{saveError}</p>
          <IconButton aria-label="Dismiss tab save error" onClick={() => setSaveError(undefined)}><X size={12} /></IconButton>
        </div>
      )}
    </WindowBoundary>
  );
}

function UnavailableWindow() {
  return <p className="pane-content" role="status">Unable to open this tab.</p>;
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
