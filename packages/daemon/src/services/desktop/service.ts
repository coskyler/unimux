import type { CliCommands } from "../../cli/catalog.js";
import { randomUUID } from "node:crypto";
import { desktopMethods, layoutPanes, rpcError, type DesktopCommand, type DesktopReply, type TabLocation } from "@unimux/daemon-protocol";
import { RpcError } from "../../errors.js";
import { notification, route, type SendNotification } from "../../transport/rpc.js";

function unavailable(message: string) { return new RpcError(rpcError.unavailable, message); }

export function createDesktopService(cli: CliCommands) {
  type Host = (command: DesktopCommand) => Promise<DesktopReply>;
  type Follows = (sessionId: string) => boolean;
  const hosts = new Map<Host, Follows | undefined>();

  async function inspect(sessionId?: string, all = false) {
    // Only local windows share a catalog. Remote webviews can report the live
    // workspace displaying a session to which their own channel subscribes.
    const eligible = [...hosts].filter(([, follows]) => !follows || sessionId && follows(sessionId));
    if (!eligible.length) throw unavailable("Open the Unimux desktop app first.");
    const local = eligible.find(([, follows]) => !follows)?.[0];
    const batches = await Promise.all(eligible.map(async ([host, follows]) => {
      const result = await host({ kind: "inspect", sessionId, catalog: host === local ? (all ? "all" : "open") : undefined });
      if (!("workspaces" in result)) throw unavailable("Invalid desktop layout reply.");
      return { result, host, follows };
    }));
    const entries = batches.flatMap(({ result, host, follows }) => result.workspaces
      .filter(workspace => !follows || workspace.window && sessionId && follows(sessionId) &&
        [...layoutPanes(workspace.layout)].some(p => p.tabs.some(tab => tab.caller)))
      .map(workspace => ({ workspace, host, follows })));
    if (local) {
      const expected = batches.find(batch => batch.host === local)?.result.openWorkspaceIds;
      const online = new Set(entries.filter(e => !e.follows && e.workspace.window).map(e => e.workspace.id));
      if (!expected || expected.some(id => !online.has(id))) throw unavailable("An open workspace has not connected to the daemon yet.");
    }
    if (new Set(entries.map(e => e.workspace.id)).size !== entries.length) throw unavailable("Workspace placement changed. Inspect the layout again.");
    return entries;
  }

  function callers(entries: Awaited<ReturnType<typeof inspect>>): TabLocation[] {
    const locations: TabLocation[] = [];
    for (const { workspace } of entries) {
      if (!workspace.window) continue;
      for (const { pane, tabs } of layoutPanes(workspace.layout)) {
        for (const tab of tabs) if (tab.caller) locations.push({ workspace: workspace.id, window: workspace.window, pane, tab: tab.id });
      }
    }
    return locations;
  }

  function connect(send: SendNotification, follows?: Follows) {
    const pending = new Map<string, (result: DesktopReply) => void>();
    const host: Host = command => new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(unavailable("Desktop did not confirm the request. Inspect the layout before retrying."));
      }, 30_000);
      pending.set(id, result => {
        clearTimeout(timer);
        pending.delete(id);
        if ("error" in result) reject(unavailable(result.error));
        else resolve(result);
      });
      send(notification("desktop.request", { id, command }));
    });
    const observer = {
      "desktop.host": route(desktopMethods["desktop.host"], ({ enabled }) => {
        if (enabled) hosts.set(host, follows);
        else hosts.delete(host);
      }),
      "desktop.reply": route(desktopMethods["desktop.reply"], ({ id, result }) => pending.get(id)?.(result)),
    };
    return {
      observer,
      handlers: {
        ...observer,
        "desktop.identify": route(desktopMethods["desktop.identify"], async ({ sessionId }) => {
          cli.require("identify", sessionId);
          return callers(await inspect(sessionId));
        }),
        "desktop.tree": route(desktopMethods["desktop.tree"], async ({ sessionId, all }) => {
          cli.require("tree", sessionId);
          const entries = await inspect(sessionId, all);
          const matches = new Set(callers(entries).map(m => m.workspace));
          if (!all && !matches.size) throw unavailable("No open workspace matches the caller. Run unimux tree --all.");
          return entries.filter(e => all || matches.has(e.workspace.id)).map(e => e.workspace);
        }),
        "desktop.open": route(desktopMethods["desktop.open"], async ({ sessionId, pane, placement, launch }) => {
          cli.require("open source", sessionId);
          const entries = await inspect(sessionId);
          const matches = callers(entries);
          const caller = !pane && matches.length === 1 ? matches[0] : undefined;
          const target = pane ?? caller?.pane;
          if (!target) throw unavailable("Choose an explicit --pane from unimux tree --all. The caller needs exactly one matching tab for automatic placement.");
          const entry = entries.find(({ workspace }) => [...layoutPanes(workspace.layout)].some(p => p.pane === target));
          if (!entry) throw unavailable("That pane is not open. Run unimux tree --all.");
          const guard = entry.follows ? matches.find(m => m.workspace === entry.workspace.id) : caller;
          if (entry.follows && (!guard || !sessionId || !entry.follows(sessionId))) throw unavailable("The caller is no longer connected.");
          const result = await entry.host({ kind: "open", workspace: entry.workspace.id, pane: target, placement, launch,
            ...(guard && sessionId && { caller: { sessionId, tab: guard.tab, ...(pane && { pane: guard.pane }) } }) });
          if (!("opened" in result)) throw unavailable("Invalid desktop open reply.");
          return result.opened;
        }),
      },
      close() {
        hosts.delete(host);
        for (const finish of pending.values()) finish({ error: "The desktop disconnected before confirming the request." });
      },
    };
  }
  return { connect };
}
