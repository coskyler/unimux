import { z } from "zod";

const name = z.string().min(1).refine(s => !s.includes("\0"));
export const sourcePath = name.refine(s => s.split("/").every(part => part && part !== "." && part !== ".."), "Expected a relative file path");
const endpoint = z.union([z.enum(["index", "workingTree", "emptyTree"]), z.strictObject({ ref: name })]);
export const sourceTarget = z.strictObject({
  cwd: name, ref: name.optional(), diff: z.strictObject({ from: endpoint, to: endpoint }).optional(),
}).refine(t => !(t.ref && t.diff), "Choose either a revision or a comparison");
export const sourceLaunch = sourceTarget.safeExtend({
  title: name.refine(s => !!s.trim()), path: sourcePath.optional(), sidebarOpen: z.boolean().optional(),
});
export type SourceViewerLaunch = z.infer<typeof sourceLaunch>;
export type SourceTarget = z.infer<typeof sourceTarget>;
export type SourceEndpoint = z.infer<typeof endpoint>;
export type SourceChange = { path: string; previousPath?: string; status: "renamed" | "added" | "modified" | "deleted" | "conflicted"; added: number; deleted: number; binary: boolean };
export type SourceEntry = { path: string; directory: boolean };
export type SourceFile =
  | { kind: "text"; text: string; lines: number }
  | { kind: "patch"; patch: string }
  | { kind: "image"; mime: string; data: string; size: number }
  | { kind: "binary"; mime: string; size: number };
const handle = z.strictObject({ handle: name });
const exportFile = handle.extend({ path: sourcePath, side: z.enum(["from", "to"]).optional() });
export const gitMethods = {
  "git.resolve": sourceTarget,
  "git.open": sourceTarget,
  "git.close": handle,
  "git.changes": handle,
  "git.directory": handle.extend({ path: sourcePath.optional() }),
  "git.file": handle.extend({ path: sourcePath, previousPath: sourcePath.optional() }),
  "git.export": exportFile,
  "git.external": z.union([exportFile, z.strictObject({ hostId: z.uuid(), ticket: z.uuid(), path: sourcePath })]),
};
export interface GitResults {
  "git.resolve": SourceTarget;
  "git.open": { handle: string };
  "git.close": null;
  "git.changes": SourceChange[];
  "git.directory": SourceEntry[];
  "git.file": SourceFile;
  "git.export": { ticket: string };
  "git.external": null;
}
