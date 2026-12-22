import { mergeConversationItems } from "@unimux/daemon-protocol";
import type { SessionState } from "../../agentClient/session";
import { collectTurnFacts, itemTurn, projectTimeline, type TimelineEntry } from "./timelineModel";
import type { HistoryRange } from "./transcriptHistory";

const ESTIMATED_DISCLOSURE_HEIGHT = 22;

export interface TranscriptRow {
  id: string;
  entry?: TimelineEntry;
  page?: HistoryRange;
  spacerHeight?: number;
  stickyThrough?: number;
}

// Preserve the expanded estimate when a whole page reduces to its disclosure.
export function contributesToPageHeight({ entry, page }: TranscriptRow) {
  if (!entry || !page?.items) return false;
  return entry.kind !== "work" || entry.expanded || !page.work;
}

export function projectTranscriptWindow(
  data: SessionState | undefined,
  pages: readonly HistoryRange[],
  expanded: ReadonlySet<string>,
  flags: Parameters<typeof projectTimeline>[2],
) {
  const items = mergeConversationItems(
    pages.flatMap(page => page.items ?? (page.work ? page.outcomes : undefined) ?? []),
    data?.items ?? [],
  );
  const facts = collectTurnFacts(items);
  // Mixed pages already have a spacer. Use their outcomes only to label
  // visible work, without inserting a second heading inside the spacer.
  for (const page of pages) {
    if (page.items || page.work || !page.outcomes) continue;
    for (const marker of page.outcomes) {
      const turn = marker.turnId && facts.get(marker.turnId);
      if (turn) turn.outcome ??= marker;
    }
  }
  const timeline = projectTimeline(data && { ...data, items }, expanded, flags, facts);
  // Reserve at most one disclosure for a folded turn even if every page
  // containing its activity has been evicted. Expanding restores the gaps.
  const covered = new Set(timeline.entries.flatMap(entry =>
    entry.kind === "work" && entry.expandable ? [entry.id] : []));
  const gaps = new Map<HistoryRange, number>();
  let omittedHeight = 0;
  for (const page of pages) {
    if (page.items) continue;
    let height = page.height;
    if (page.work && timeline.isFolded(page.work)) {
      height = 0;
      for (const id of page.work.keys()) {
        if (covered.has(id)) continue;
        covered.add(id);
        height += ESTIMATED_DISCLOSURE_HEIGHT;
      }
      if (!height) continue;
    }
    gaps.set(page, height);
    omittedHeight += height;
  }
  // Compress unloaded ranges only when the browser's scroll extent is at risk.
  const scale = Math.min(1, 4_000_000 / Math.max(1, omittedHeight));
  const rows: TranscriptRow[] = [];
  let index = 0;
  function appendGaps(before: number) {
    while (index < pages.length && pages[index]!.before <= before) {
      const page = pages[index++]!;
      const height = gaps.get(page);
      if (height !== undefined) {
        // Splitting an offline interval changes its identity at either edge.
        rows.push({ id: `gap:${page.first}:${page.before}`, page, spacerHeight: Math.max(1, height * scale) });
      }
    }
  }
  for (const entry of timeline.entries) {
    const sequence = entry.kind === "item" ? entry.item.sequence : entry.sequence;
    appendGaps(sequence);
    const page = pages[index];
    rows.push({ id: entry.id, entry, page: page && page.first <= sequence && page.items ? page : undefined });
  }
  appendGaps(Infinity);

  let disclosure: TranscriptRow | undefined;
  for (const [index, row] of rows.entries()) {
    const { entry, page } = row;
    if (entry?.kind === "work") {
      disclosure = entry.expanded ? row : undefined;
    } else if (disclosure) {
      const nested = entry ? entry.nested && `work:${itemTurn(entry.item)}` === disclosure.id : page?.work?.has(disclosure.id);
      if (nested) disclosure.stickyThrough = index;
    }
  }
  return { rows, pendingIds: timeline.pendingIds, retainedItems: items.length };
}
