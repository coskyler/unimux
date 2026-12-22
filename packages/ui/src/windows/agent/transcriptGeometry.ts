import type { HistoryRange } from "./transcriptHistory";
import type { TranscriptRow } from "./transcriptWindow";

export const GAP = 13;
export type Anchor = {
  id: string;
  inset: number;
  page?: HistoryRange;
  block?: { node: Element; offset: number };
};
export type Position = { anchor: Anchor | null; distance: number; height: number };

export type RowSize = { width: number; height: number };

export function layoutRows(rows: readonly TranscriptRow[], sizes: Map<string, RowSize>) {
  let total = 17;
  const items = rows.map((row, index) => {
    const start = total;
    // WebKit rounds scrollTop to CSS pixels. Keep row origins on the same
    // grid so repeated measurements above the reader cannot accumulate drift.
    const size = Math.ceil(row.spacerHeight ?? sizes.get(row.id)?.height ?? 53);
    total += size + GAP;
    return { row, index, start, size, end: start + size, rangeEnd: start + size };
  });
  // Sticky controls stay mounted across their range without changing row offsets.
  for (const item of items) {
    if (item.row.stickyThrough !== undefined) item.rangeEnd = items[item.row.stickyThrough]!.end;
  }
  return { items, total, byId: new Map(items.map(item => [item.row.id, item])) };
}

type Layout = ReturnType<typeof layoutRows>;

// Row geometry is top-down. The browser measures from the bottom, so a
// prepend changes both the row offset and the extent by the same amount.
export function readingAnchor(layout: Layout, distance: number, height: number): Anchor | null {
  const top = Math.max(0, layout.total - height - distance);
  let item = layout.items.find(item => item.end > top) ?? layout.items.at(-1);
  // A turn can acquire earlier children under the same header on the next page.
  if (item?.row.entry?.kind === "work") item = layout.items[item.index + 1] ?? item;
  return item ? { id: item.row.id, inset: top - item.start, page: item.row.page } : null;
}

// Lists, quotes and tables can span the whole viewport. Search each
// container for the first visible child without measuring every sibling.
function readingBlock(markdown: Element, top: number) {
  let node: Element | undefined;
  do {
    const children: HTMLCollection = (node ?? markdown).children;
    let low = 0, high = children.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (children[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    const child = children[low];
    if (!child) break;
    node = child;
  } while (node.matches("ul, ol, li, blockquote, .agent-table, table, thead, tbody, tfoot"));
  return node;
}

// Inside a long response, refine the row inset with the first visible
// Markdown block. A late image can move this block without moving the row.
export function measureReadingBlock(anchor: Anchor, row: HTMLElement, rowTop: number) {
  const block = anchor.block;
  if (block && row.contains(block.node)) {
    const offset = block.node.getBoundingClientRect().top - rowTop;
    const delta = offset - block.offset;
    anchor.inset += delta;
    block.offset = offset;
    return delta !== 0;
  }
  anchor.block = undefined;
  if (anchor.inset <= 0) return false;
  const markdown = row.querySelector(".agent-markdown");
  if (!markdown) return false;
  const node = readingBlock(markdown, rowTop + anchor.inset);
  if (node) anchor.block = { node, offset: node.getBoundingClientRect().top - rowTop };
  return false;
}

export function targetDistance(layout: Layout, { anchor, height, distance }: Position) {
  if (!anchor) return 0;
  const max = Math.max(0, layout.total - height);
  const item = layout.byId.get(anchor.id);
  // A reloaded spacer expands into individual rows at the same page origin.
  const page = !item && anchor.page && layout.items.find(item => item.row.page === anchor.page);
  const top = item ? item.start + Math.min(anchor.inset, item.size - 1)
    : page ? page.start + anchor.inset : max - distance;
  return Math.max(0, Math.min(max - top, max));
}
