import type { FileTreeVisibleRow } from "@pierre/trees";
import type { SourceChange } from "@unimux/daemon-protocol";

export function diffCounts(change?: SourceChange) {
  const parts = [];
  if (change?.added) parts.push({ text: `+${change.added.toLocaleString()}`, color: "var(--syntax-string)" });
  if (change?.deleted) parts.push({ text: `−${change.deleted.toLocaleString()}`, color: "var(--syntax-deletion)" });
  return parts;
}

export function initialTreeWidth(rows: readonly FileTreeVisibleRow[], changes: ReadonlyMap<string, SourceChange>) {
  if (!rows.length) return 96;
  const style = getComputedStyle(document.documentElement);
  const canvas = document.createElement("canvas").getContext("2d")!;
  canvas.font = `${style.getPropertyValue("--font-size-compact").trim()} ${style.getPropertyValue("--font-ui").trim()}`;
  const countGap = parseFloat(style.getPropertyValue("--surface-padding"));
  const widths = rows.map(row => {
    const name = row.flattenedSegments?.map(segment => segment.name).join("/") ?? row.name;
    // Compact tree rows reserve space for the icon, gutters, and each indentation guide.
    const segmentSpacing = 4 * Math.max(0, (row.flattenedSegments?.length ?? 0) - 1);
    const label = 52 + row.depth * 19 + canvas.measureText(name).width + segmentSpacing;
    const counts = diffCounts(changes.get(row.path));
    if (!counts.length) return label + (changes.size ? 18 : 0);
    return label + 12 + counts.reduce((sum, part) => sum + canvas.measureText(part.text).width, 0)
      + (counts.length - 1) * countGap;
  }).sort((a, b) => a - b);
  const widest = widths[widths.length - 1]!;
  return Math.ceil(Math.min(widest, Math.max(320, widths[Math.ceil(widths.length * 0.9) - 1]!)));
}
