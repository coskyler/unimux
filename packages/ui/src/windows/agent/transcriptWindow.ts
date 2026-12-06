import { mergeConversationItems } from "@unimux/daemon-protocol";
import type { SessionState } from "../../agentClient/session";
import { projectTimeline, type TimelineEntry } from "./timelineModel";
import type { HistoryRange } from "./transcriptHistory";

export interface TranscriptRow {
  id: string;
  entry?: TimelineEntry;
  page?: HistoryRange;
  spacerHeight?: number;
}

export function projectTranscriptWindow(
  data: SessionState | undefined,
  pages: readonly HistoryRange[],
  expanded: ReadonlySet<string>,
  flags: Parameters<typeof projectTimeline>[2],
) {
  // Browsers cap a scroll element's pixel height. Compress only unloaded
  // ranges once a reader has revealed millions of pixels of history.
  const omittedHeight = pages.reduce((sum, page) => sum + (page.items ? 0 : page.height), 0);
  const scale = Math.min(1, 4_000_000 / Math.max(1, omittedHeight));
  const spacer = (page: HistoryRange): TranscriptRow => ({
    id: "gap:" + page.before,
    page,
    spacerHeight: Math.max(1, page.height * scale),
  });
  const resident = pages.filter((page) => page.items);
  const items = mergeConversationItems(
    resident.flatMap((page) => page.items!),
    data?.items ?? [],
  );
  const timeline = projectTimeline(data && { ...data, items }, expanded, flags);
  const rows: TranscriptRow[] = [];
  let index = 0;
  for (const entry of timeline.entries) {
    const sequence = entry.kind === "item" ? entry.item.sequence : entry.sequence;
    while (index < pages.length && pages[index]!.before <= sequence) {
      const page = pages[index++]!;
      if (!page.items) rows.push(spacer(page));
    }
    const page = pages[index];
    rows.push({ id: entry.id, entry, page: page && page.first <= sequence && page.items ? page : undefined });
  }
  for (; index < pages.length; index++) {
    const page = pages[index]!;
    if (!page.items) rows.push(spacer(page));
  }
  return { rows, pendingIds: timeline.pendingIds, retainedItems: items.length };
}
