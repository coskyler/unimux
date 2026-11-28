import type { SerializedDockview } from "dockview-react";

const STORAGE_KEY = "unimux.workspaces.v1";

export interface Workspace {
  id: string;
  name: string;
}

export interface WorkspaceCatalog {
  workspaces: Workspace[];
  activeId: string;
  sidebarVisible: boolean;
  layouts: Record<string, SerializedDockview>;
}

const defaultCatalog: WorkspaceCatalog = {
  workspaces: [
    { id: "unimux", name: "unimux" },
    { id: "experiments", name: "Experiments" },
    { id: "scratch", name: "Scratch" },
  ],
  activeId: "unimux",
  sidebarVisible: true,
  layouts: {},
};

export function createLayoutId(): string {
  // getRandomValues also works in webviews that treat an app protocol as non-secure.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function readCatalog(): WorkspaceCatalog {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (!isObject(saved) || !Array.isArray(saved.workspaces) || !isObject(saved.layouts)) return defaultCatalog;
    const workspaces = Array.from(new Map(saved.workspaces.filter(isWorkspace).map((workspace) => [workspace.id, workspace])).values());
    const active = workspaces.find(({ id }) => id === saved.activeId) ?? workspaces[0];
    if (!active) return defaultCatalog;
    const layouts: WorkspaceCatalog["layouts"] = Object.create(null);
    for (const { id } of workspaces) {
      const layout = saved.layouts[id];
      if (isObject(layout) && isObject(layout.grid) && isObject(layout.panels)) {
        // Dockview owns the layout schema and restores its nested tree.
        layouts[id] = layout as unknown as SerializedDockview;
      }
    }
    return { workspaces, activeId: active.id, sidebarVisible: saved.sidebarVisible !== false, layouts };
  } catch {
    return defaultCatalog;
  }
}

export function writeCatalog(catalog: WorkspaceCatalog): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(catalog));
  } catch {
    // A disabled or full storage area should leave the current layout usable.
  }
}

function isWorkspace(value: unknown): value is Workspace {
  return isObject(value) && typeof value.id === "string" && /^[a-z0-9-]{1,60}$/.test(value.id) &&
    typeof value.name === "string" && !!value.name.trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
