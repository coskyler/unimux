import { fromMarkdown } from "mdast-util-from-markdown";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { localFilePath } from "@unimux/agent-protocol";

/** Authorize the destination of an actual Markdown occurrence in this message. */
export function messageFilePath(text: string, cwd: string, source: string) {
  const reference = localFilePath(source);
  if (!reference) return;
  const used = new Set<string>();
  const definitions = new Map<string, string>();
  const matches = (url: string) => localFilePath(url) === reference;
  type Root = ReturnType<typeof fromMarkdown>;
  const nodes: (Root | Root["children"][number])[] = [fromMarkdown(text)];
  let found = false;
  while (nodes.length) {
    const node = nodes.pop()!;
    if ((node.type === "image" || node.type === "link") && matches(node.url)) { found = true; break; }
    if (node.type === "imageReference" || node.type === "linkReference") used.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) nodes.push(node.children[i]!);
  }
  if (!found && !Array.from(used).some(id => matches(definitions.get(id) ?? ""))) return;
  const path = /^~[\\/]/.test(reference)
    ? resolve(homedir(), reference.slice(2))
    : resolve(cwd, reference);
  if (process.platform === "win32" && (path.startsWith("\\\\") ||
    path.slice(2).split("\\").some(part => part.includes(":") || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)))) return;
  return path;
}
