import { fromMarkdown } from "mdast-util-from-markdown";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { type MediaReference } from "@unimux/agent-protocol";
import { attachmentMime, type AttachmentStore } from "./attachments.js";

/** Parse actual Markdown nodes (not fenced examples), including references. */
export function markdownMediaSources(text: string): string[] {
  const root = fromMarkdown(text);
  const definitions = new Map<string, string>();
  const references: { url?: string; identifier?: string; image: boolean }[] = [];
  type Node = {type:string;identifier?:string;url?:string;children?:Node[]};
  const pending: Node[] = [root as Node];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "definition" && node.identifier && node.url) definitions.set(node.identifier, node.url);
    if (node.type === "image" || node.type === "link") references.push({ url: node.url, image: node.type === "image" });
    if (node.type === "imageReference" || node.type === "linkReference") references.push({ identifier: node.identifier, image: node.type === "imageReference" });
    if (node.children) for (let i=node.children.length-1;i>=0;i--) pending.push(node.children[i]!);
  }
  const sources = new Set<string>();
  for (const ref of references) {
    const source = ref.url ?? definitions.get(ref.identifier ?? "");
    if (!source) continue;
    const mime = attachmentMime(source.split(/[?#]/)[0] ?? "");
    if (ref.image || mime?.startsWith("video/")) sources.add(source);
  }
  return [...sources];
}

function localPath(source: string, cwd: string): string | undefined {
  try {
    if (/^file:/i.test(source)) {
      const url = new URL(source);
      if (url.hostname && url.hostname !== "localhost") return;
      return fileURLToPath(url);
    }
    // Never make a network request on behalf of Markdown. Windows UNC and
    // device paths are not local workspace media.
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\)/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) return;
    const path = decodeURIComponent(source.split(/[?#]/)[0] ?? "");
    if (!path || path.includes("\0")) return;
    return resolve(cwd, path.startsWith("~/") || path.startsWith("~\\") ? resolve(homedir(), path.slice(2)) : path);
  } catch { return; }
}

function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export async function acquireMarkdownMedia(text: string, cwd: string, store: AttachmentStore): Promise<MediaReference[]> {
  const sources = markdownMediaSources(text);
  const output: MediaReference[] = [];
  for (const source of sources) {
    const path = localPath(source, cwd);
    if (!path || !/^(image|video)\//.test(attachmentMime(path) ?? "")) continue;
    try {
      const resolved = await realpath(path);
      if (!within(cwd, resolved)) {
        output.push({ source, error: "Media is outside the conversation folder" });
        continue;
      }
      const attachment = await store.stageMedia(resolved, cwd);
      output.push({ source, attachment });
    } catch {
      output.push({ source, error: "Media file is unavailable" });
    }
  }
  return output;
}
