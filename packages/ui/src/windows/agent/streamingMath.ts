import type { Nodes, Root } from "mdast";
import type { Plugin } from "unified";

function trailingFormula(node: Nodes, end: number): number | undefined {
  if (node.position?.end.offset !== end) return;
  if (node.type === "math" || node.type === "inlineMath") return node.position.start.offset;
  if ("children" in node && node.children.length) return trailingFormula(node.children.at(-1)!, end);
}

// Ask the installed math grammar whether a closing delimiter would complete the
// final expression. Code, HTML, escaped delimiters and prices keep their Markdown meaning.
export const remarkStreamingMath: Plugin<[], Root> = function () {
  return (tree, file) => {
    const tail = tree.children.at(-1);
    if (!tail) return;
    const source = String(file);
    const closers = new Set<string>();
    function visit(node: Nodes) {
      if (node.type === "text" && node.position) {
        const raw = source.slice(node.position.start.offset, node.position.end.offset);
        for (const match of raw.matchAll(/\$+|\\[([]/g)) {
          const token = match[0];
          if (token === "$" && /\s/.test(raw.charAt(match.index + 1))) continue;
          closers.add(token === "\\(" ? "\\)" : token === "\\[" ? "\n\\]" : token.length > 1 ? "\n" + token : token);
        }
      } else if ("children" in node) node.children.forEach(visit);
    }
    visit(tail);
    for (const closer of closers) {
      const probe = source + "x" + closer;
      const start = trailingFormula(this.parse(probe) as Root, probe.length);
      if (start === undefined) continue;
      const expression = source.slice(start);
      // A leading amount stays readable until there is evidence of a formula.
      if (/^\$\d/.test(expression) && !/^\$[\d.,]+(?:[a-z]\b|\s*[-+*/^_=\\{])/.test(expression)) continue;
      file.value = source.slice(0, start);
      return this.parse(file) as Root;
    }
  };
};
