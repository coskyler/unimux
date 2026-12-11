import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { desktopMethods, type LayoutNode, type SourceEndpoint, type TabLocation, type WorkspaceLayout } from "@unimux/daemon-protocol";
import { daemonRequest } from "./client.js";

const help = `unimux identify [--json]
unimux tree [--all] [--json]
unimux tasks [--json] | unimux tasks wait|unwait TASK_ID
unimux open source [--cwd DIR] [--title TITLE] [--ref REV | --from ENDPOINT --to ENDPOINT]
                   [--path FILE] [--sidebar open|closed] [--pane ID] [--placement within|right|below] [--json]

Open a folder, revision or comparison to the right of your Agent tab, preserving focus.
Endpoints are Git refs, index, workingTree or emptyTree. Use ref:NAME to force a Git ref.
Use tree --all to find a destination when several tabs display this session or when running outside an agent.

Examples:
  unimux open source --from HEAD --to workingTree --title "Current changes"
  unimux open source --ref HEAD --path src/main.ts --pane WORKSPACE/GROUP --placement within`;

function formatLocation(loc: TabLocation) {
  return `window ${loc.window} · workspace ${loc.workspace} · pane ${loc.pane} · tab ${loc.tab}`;
}
function formatWorkspace(w: WorkspaceLayout) {
  const lines = [`${w.name} [${w.id}] · ${w.window ?? "closed"}`];
  function visit(node: LayoutNode, indent: string) {
    if ("pane" in node) {
      lines.push(indent + "pane " + node.pane);
      for (const tab of node.tabs) lines.push(`${indent}  ${tab.title} [${tab.id}]${tab.caller ? " (caller)" : ""}`);
    } else {
      lines.push(indent + (node.split === "horizontal" ? "left / right" : "top / bottom"));
      for (const child of node.children) visit(child, indent + "  ");
    }
  }
  if (w.layout) visit(w.layout, "  ");
  return lines.join("\n");
}
function endpoint(s: string): SourceEndpoint {
  return s === "index" || s === "workingTree" || s === "emptyTree" ? s : { ref: s.replace(/^ref:/, "") };
}
async function main(args: string[]) {
  if (!args.length || args.includes("--help") || args.includes("-h")) return console.log(help);
  const [command, ...rest] = args;
  const common = { json: { type: "boolean" } } as const;
  const sessionId = process.env.UNIMUX_SESSION_ID || undefined;
  if (command === "tasks") {
    if (!sessionId) throw new Error("Run unimux tasks from a managed agent session.");
    const {values, positionals} = parseArgs({args: rest, options: common, allowPositionals: true});
    if (!positionals.length) {
      const tasks = await daemonRequest("session.background.list", {sessionId});
      console.log(values.json ? JSON.stringify(tasks) : tasks.map(w => `${w.id}  ${w.kind}  ${w.title}${w.command ? " · "+w.command : ""}${w.awaited ? " (awaited)" : ""}`).join("\n") || "No background tasks.");
    } else {
      const [action, workId] = positionals;
      if (positionals.length !== 2 || !workId || (action !== "wait" && action !== "unwait")) throw new Error("Use unimux tasks wait|unwait TASK_ID");
      await daemonRequest("session.background.await", {sessionId,workId,waiting:action === "wait"});
    }
  } else if (command === "identify") {
    const { values } = parseArgs({ args: rest, options: common });
    const matches = await daemonRequest("desktop.identify", { sessionId });
    console.log(values.json ? JSON.stringify(matches) : matches.map(formatLocation).join("\n") || "No matching open tab.");
  } else if (command === "tree") {
    const { values } = parseArgs({ args: rest, options: { ...common, all: { type: "boolean" } } });
    const workspaces = await daemonRequest("desktop.tree", { sessionId, all: !!values.all });
    console.log(values.json ? JSON.stringify(workspaces) : workspaces.map(formatWorkspace).join("\n"));
  } else if (command === "open" && rest.shift() === "source") {
    const string = { type: "string" } as const;
    const { values: v } = parseArgs({ args: rest, options: { ...common, cwd: string, title: string, ref: string,
      from: string, to: string, path: string, sidebar: string, pane: string, placement: string } });
    if ((v.from === undefined) !== (v.to === undefined)) throw new Error("Pass both --from and --to.");
    if (v.sidebar !== undefined && !["open", "closed"].includes(v.sidebar)) throw new Error("--sidebar expects open or closed.");
    const cwd = resolve(v.cwd ?? ".");
    const diff = v.from !== undefined && v.to !== undefined ? { from: endpoint(v.from), to: endpoint(v.to) } : undefined;
    const options = { cwd, title: v.title ?? (basename(cwd) || cwd), ref: v.ref, path: v.path, sidebarOpen: v.sidebar !== "closed", diff };
    const params = desktopMethods["desktop.open"].safeParse({
      sessionId, pane: v.pane, placement: v.placement ?? "right", launch: { kind: "source", options },
    });
    if (!params.success) throw new Error(params.error.issues[0]?.message ?? "Invalid source viewer options.");
    const opened = await daemonRequest("desktop.open", params.data);
    console.log(v.json ? JSON.stringify(opened) : formatLocation(opened));
  } else throw new Error("Unknown command. Run unimux --help.");
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
