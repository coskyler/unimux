import { fromMarkdown } from "mdast-util-from-markdown";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { localMediaReference } from "@unimux/agent-protocol";

/** Authorize the destination of an actual Markdown occurrence in this message. */
export function messageMediaPath(text: string, cwd: string, source: string) {
  const reference = localMediaReference(source);
  if (!reference) return;
  const used = new Set<string>();
  const definitions = new Map<string, string>();
  const matches = (url: string) => localMediaReference(url)?.path === reference.path;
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
  const path = /^~[\\/]/.test(reference.path)
    ? resolve(homedir(), reference.path.slice(2))
    : resolve(cwd, reference.path);
  if (process.platform === "win32" && (path.startsWith("\\\\") ||
    path.slice(2).split("\\").some(part => part.includes(":") || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)))) return;
  return path;
}
