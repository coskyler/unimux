import { z } from "zod";
import { sourceLaunch } from "./git/source.js";

const id = z.string().min(1);
const session = z.strictObject({ sessionId: id.optional() });
const placement = z.enum(["within", "right", "below"]);
const windowLaunch = z.strictObject({ kind: z.literal("source"), options: sourceLaunch });
export type WindowLaunch = z.infer<typeof windowLaunch>;
const open = session.extend({ pane: id.optional(), placement, launch: windowLaunch });
const tab = z.strictObject({ id, title: z.string(), caller: z.boolean() });
export type LayoutNode =
  | { pane: string; tabs: z.infer<typeof tab>[] }
  | { split: "horizontal" | "vertical"; children: LayoutNode[] };
const node: z.ZodType<LayoutNode> = z.lazy(() => z.union([
  z.strictObject({ pane: id, tabs: z.array(tab) }),
  z.strictObject({ split: z.enum(["horizontal", "vertical"]), children: z.array(node) }),
]));
const workspace = z.strictObject({ id, name: z.string(), window: id.nullable(), layout: node.nullable() });
export type WorkspaceLayout = z.infer<typeof workspace>;
const location = z.strictObject({ workspace: id, window: id, pane: id, tab: id });
export type TabLocation = z.infer<typeof location>;
const snapshot = z.strictObject({ workspaces: z.array(workspace), openWorkspaceIds: z.array(id).optional() });
const opened = z.strictObject({ opened: location });
const reply = z.union([snapshot, opened, z.strictObject({ error: id })]);
export type DesktopReply = z.infer<typeof reply>;
export const desktopMethods = {
  "desktop.identify": session,
  "desktop.tree": session.extend({ all: z.boolean() }),
  "desktop.open": open,
  "desktop.host": z.strictObject({ enabled: z.boolean() }),
  "desktop.reply": z.strictObject({ id, result: reply }),
};
export type DesktopCommand =
  | { kind: "inspect"; sessionId?: string; catalog?: "open" | "all" }
  | { kind: "open"; workspace: string; pane: string; placement: z.infer<typeof placement>;
      caller?: { sessionId: string; tab: string; pane?: string }; launch: WindowLaunch };
export type DesktopRequest = { id: string; command: DesktopCommand };
export interface DesktopResults {
  "desktop.identify": TabLocation[];
  "desktop.tree": WorkspaceLayout[];
  "desktop.open": TabLocation;
  "desktop.host": null;
  "desktop.reply": null;
}

export function* layoutPanes(node: LayoutNode | null): Generator<Extract<LayoutNode, { pane: string }>> {
  if (!node) return;
  if ("pane" in node) yield node;
  else for (const child of node.children) yield* layoutPanes(child);
}
