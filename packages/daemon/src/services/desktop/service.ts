import type { CliCommands } from "../../cli/catalog.js";
import { randomUUID } from "node:crypto";
import { desktopMethods, layoutPanes, rpcError, type DesktopCommand, type DesktopReply, type TabLocation } from "@unimux/daemon-protocol";
import { RpcError } from "../../errors.js";
import { notification, route, type SendNotification } from "../../transport/rpc.js";

function unavailable(message: string) { return new RpcError(rpcError.unavailable, message); }

export function createDesktopService(cli: CliCommands) {
  type Host = (command: DesktopCommand) => Promise<DesktopReply>;
  const hosts = new Set<Host>();

  async function inspect(sessionId?: string, all = false) {
    if (!hosts.size) throw unavailable("Open the Unimux desktop app first.");
    const batches = await Promise.all([...hosts].map(async (host, i) => {
      const result = await host({ kind: "inspect", sessionId, catalog: i === 0 ? (all ? "all" : "open") : undefined });
      if (!("workspaces" in result)) throw unavailable("Invalid desktop layout reply.");
      return { result, host };
    }));
    const entries = batches.flatMap(({ result, host }) => result.workspaces.map(workspace => ({ workspace, host })));
    const expected = batches[0]?.result.openWorkspaceIds;
    const online = new Set(entries.filter(e => e.workspace.window).map(e => e.workspace.id));
    if (!expected || expected.some(id => !online.has(id))) throw unavailable("An open workspace has not connected to the daemon yet.");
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

  function connect(send: SendNotification) {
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
    return {
      handlers: {
        "desktop.host": route(desktopMethods["desktop.host"], ({ enabled }) => { if (enabled) hosts.add(host); else hosts.delete(host); }),
        "desktop.reply": route(desktopMethods["desktop.reply"], ({ id, result }) => pending.get(id)?.(result)),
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
          const result = await entry.host({ kind: "open", workspace: entry.workspace.id, pane: target, placement, launch,
            ...(caller && sessionId && { caller: { sessionId, tab: caller.tab } }) });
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
