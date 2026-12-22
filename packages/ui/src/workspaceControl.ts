import { Orientation, type SerializedDockview } from "dockview-react";
import { LOCAL_HOST, type LayoutNode, type WorkspaceLayout } from "@unimux/daemon-protocol";
import type { HostRegistry } from "./agentClient/hosts";
import type { WorkspaceCommands } from "./workspaceDock";
import type { DesktopHost } from "./workspaceHost";
import type { WorkspaceStore } from "./workspaces";
import type { WindowSession } from "./windows/registry";
import type { WindowConfiguration } from "./windows/configuration";

function layoutTree(workspace: string, layout: SerializedDockview | null, tab: (id: string) => { title: string; caller: boolean }): LayoutNode | null {
  if (!layout) return null;
  function visit(node: SerializedDockview["grid"]["root"], horizontal: boolean): LayoutNode {
    if (!Array.isArray(node.data)) {
      return { pane: workspace + "/" + node.data.id, tabs: node.data.views.map(id => ({ id, ...tab(id) })) };
    }
    const children = node.data.map(child => visit(child, !horizontal));
    return children.length === 1 ? children[0]! : { split: horizontal ? "horizontal" : "vertical", children };
  }
  return visit(layout.grid.root, layout.grid.orientation === Orientation.HORIZONTAL);
}

export function bindWorkspaceControl(hosts: HostRegistry, host: DesktopHost, store: WorkspaceStore, windows: WindowConfiguration,
  current: () => WorkspaceCommands | undefined) {
  return hosts.serveDesktop(async (client, command) => {
    const local = client.hostId === LOCAL_HOST;
    const dock = current();
    const { activeId, workspaces } = store.getShell();
    if (activeId && dock?.workspaceId !== activeId) throw new Error("Workspace is changing.");
    const resolveTab = (id: string) => windows.registry.resolve(store.getBoard(activeId).windows[id]);
    const matches = (session: WindowSession | undefined, id: string | undefined) =>
      session?.hostId === client.hostId && session.id === id;
    if (command.kind === "inspect") {
      const entries: WorkspaceLayout[] = [];
      let found = false;
      if (dock && activeId) entries.push({
        id: activeId, name: workspaces.find(w => w.id === activeId)!.name, window: host.label,
        layout: layoutTree(activeId, dock.api.toJSON(), id => {
          const tab = resolveTab(id);
          const caller = matches(tab?.session, command.sessionId);
          if (caller) found = true;
          return { title: tab?.title ?? id, caller };
        }),
      });
      if (!local) return { workspaces: found ? entries : [] };
      const catalog = command.catalog && await host.layoutCatalog(command.catalog === "all");
      for (const w of catalog?.closed ?? []) {
        entries.push({ id: w.id, name: w.name, window: null, layout: layoutTree(w.id, w.layout,
          id => ({ title: w.layout?.panels[id]?.title ?? id, caller: false })) });
      }
      return { workspaces: entries, openWorkspaceIds: catalog?.open };
    }
    if (!dock || activeId !== command.workspace) throw new Error("Workspace is no longer open here.");
    const opened = await store.runTask(activeId, async checkpoint => {
      if (!windows.createForLaunch) throw new Error("Window launching is unavailable.");
      const caller = command.caller;
      const callerPresent = () => {
        if (!caller) return local;
        const group = dock.api.getPanel(caller.tab)?.group;
        return group && activeId + "/" + group.id === (caller.pane ?? command.pane)
          && matches(resolveTab(caller.tab)?.session, caller.sessionId);
      };
      if (!callerPresent()) throw new Error("The calling session is no longer open here.");
      const record = await windows.createForLaunch(command.launch, client.hostId);
      const group = dock.api.groups.find(g => activeId + "/" + g.id === command.pane);
      if (current() !== dock || !group || !callerPresent()) {
        throw new Error("The target moved or closed. Inspect the layout again.");
      }
      const tab = dock.open(record, { groupId: group.id, direction: command.placement, inactive: true });
      const location = { workspace: activeId, window: host.label, pane: activeId + "/" + dock.api.getPanel(tab)!.group.id, tab };
      await checkpoint();
      return location;
    });
    return { opened };
  });
}
