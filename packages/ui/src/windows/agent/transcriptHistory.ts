import { isConversationItemActive, mergeConversationItems, type ConversationItem } from "@unimux/daemon-protocol";
import { errorText, type AgentClient } from "../../agentClient/client";
import type { HistoryPage, SessionState } from "../../agentClient/session";
import { pageOutcomes, summarizePageWork, type OutcomeItem, type PageWork } from "./timelineModel";

const OFFLINE_PAGE = 100;

export interface HistoryRange {
  first: number;
  before: number;
  height: number;
  work?: PageWork;
  outcomes?: readonly OutcomeItem[];
  items?: readonly ConversationItem[];
  refresh?: boolean;
  offline?: boolean;
}

export interface HistoryWindow {
  near: ReadonlyMap<HistoryRange, "start" | "end">;
  pinned: ReadonlySet<HistoryRange>;
  earlier: boolean;
}

function pageContent(items: readonly ConversationItem[]) {
  return { items, work: summarizePageWork(items), outcomes: pageOutcomes(items) };
}

// Index page metadata once per history change. A streamed fragment usually
// changes only the live tail and can reuse this entire snapshot.
export function historySnapshot(pages: readonly HistoryRange[], before: number | null = null, error?: string) {
  const items: ConversationItem[] = [];
  const outcomes = new Map<string, OutcomeItem>();
  for (const page of pages) {
    if (page.items) items.push(...page.items);
    else if (page.outcomes) {
      // Mixed pages already have a spacer. Their outcomes can label
      // visible work without inserting another heading inside the gap.
      if (page.work) items.push(...page.outcomes);
      else for (const marker of page.outcomes) if (marker.turnId) outcomes.set(marker.turnId, marker);
    }
  }
  return { pages, items, outcomes, before, error };
}

export type HistorySnapshot = ReturnType<typeof historySnapshot>;

// Each tab keeps its own cursors and layout metadata when it evicts a page.
export class TranscriptHistory {
  private ranges: HistoryRange[] = [];
  private cursor: number | null;
  private tail: SessionState;
  private listeners = new Set<() => void>();
  private loading = new Map<number, Map<string, ConversationItem>>();
  private requested = new Set<number>();
  private failures = new Map<number, string>();
  private protectedPages = new Set<HistoryRange>();
  private readingSequence?: number;
  private cached?: HistorySnapshot;

  constructor(
    private client: AgentClient,
    state: SessionState,
  ) {
    this.cursor = state.historyBefore;
    this.tail = state;
  }

  private get error() {
    return this.failures.values().next().value;
  }
  retry() {
    this.failures.clear();
    this.changed();
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.cached ??= historySnapshot(this.ranges, this.cursor, this.error);
  private changed() {
    this.cached = undefined;
    for (const fn of this.listeners) fn();
  }

  private pageAt(sequence: number) {
    return this.ranges.findLast(range => range.first <= sequence && sequence < range.before);
  }

  follow() {
    const update = () => {
      const next = this.client.getSession(this.tail.session.id).data;
      if (!next || this.tail === next) return;
      let changed = this.advance(next);
      const item = next.lastChange;
      if (item && item !== this.tail.lastChange && item.sequence < (next.historyBefore ?? 0)) {
        for (const [before, updates] of this.loading) {
          if (item.sequence < before) updates.set(item.id, item);
        }
        const page = this.pageAt(item.sequence);
        if (page?.items) {
          Object.assign(page, pageContent(mergeConversationItems(page.items, [item])));
          changed = true;
        } else if (page?.work) {
          // A finished tool can now have an inline result. A full read
          // replaces this conservative summary when the page is needed.
          page.work = summarizePageWork([item], page.work);
          changed = true;
        }
      }
      this.tail = next;
      if (changed) this.changed();
    };
    const release = this.client.follow(this.tail.session.id, update);
    update();
    return () => {
      this.loading.clear();
      this.failures.clear();
      this.cached = undefined;
      release();
    };
  }

  private advance(next: SessionState) {
    const previous = this.tail;
    const fresh = next.snapshotSequence !== previous.snapshotSequence || next.sequence < previous.sequence;
    const before = next.historyBefore;
    if (fresh) {
      this.loading.clear();
      this.failures.clear();
      if (next.sequence < previous.sequence || before === null || before < (previous.historyBefore ?? 0)) {
        this.ranges = [];
        this.protectedPages.clear();
        this.cursor = before;
        return true;
      }
    }
    if (before !== null && before !== previous.historyBefore) {
      const end = Math.min(before, previous.sequence + 1);
      const items = previous.items.filter(
        (row) => row.sequence >= (previous.historyBefore ?? 0) && row.sequence < end,
      );
      if (items.length) this.ranges.push({ first: items[0]!.sequence, before: end, ...pageContent(items), height: items.length * 56 });
      if (end < before) this.ranges.push({ first: end, before, height: OFFLINE_PAGE * 56, offline: true });
      this.trim();
    }
    // Keep readable content in place until the page is current. Only the
    // fresh subscription can supply actionable requests after a disconnect.
    if (fresh && next.sequence > previous.sequence) {
      // A snapshot omits older operations that finished while disconnected.
      // Their pages can no longer be assumed to contain only folded work.
      const current = new Set(next.items.map(item => item.id));
      for (const item of previous.items) {
        if (!isConversationItemActive(item) || current.has(item.id)) continue;
        const page = this.pageAt(item.sequence);
        if (page) page.work = undefined;
      }
      for (const page of this.ranges) {
        if (!page.items) continue;
        const items = page.items.filter(item => item.type !== "request.opened" || item.resolution);
        page.items = items.length ? items : undefined;
        page.refresh = true;
      }
    }
    return fresh || before !== previous.historyBefore;
  }

  private async *readForward(first: number, before: number) {
    let after = first - 1;
    const limit = 200;
    while (after < before - 1) {
      const page = await this.client.request("session.history", {
        sessionId: this.tail.session.id,
        after,
        before,
        limit,
      });
      if (!page.timeline.length) break;
      yield page.timeline;
      if (page.timeline.length < limit) break;
      after = page.timeline.at(-1)!.sequence;
    }
  }

  private async readRange(range: HistoryRange) {
    const timeline: ConversationItem[] = [];
    for await (const items of this.readForward(range.first, range.before)) timeline.push(...items);
    return { timeline, historyBefore: null };
  }

  // A disconnect can span days. Keep one placeholder for the unread interval
  // and fetch one page at a time from the edge nearest the viewport.
  private splitOfflineRange(range: HistoryRange, page: HistoryPage, fromEnd: boolean) {
    const index = this.ranges.indexOf(range);
    if (fromEnd) {
      if (page.historyBefore !== null && page.historyBefore > range.first) {
        this.ranges.splice(index, 0, { ...range, before: page.historyBefore });
        range.first = page.historyBefore;
      }
    } else if (page.timeline.length === OFFLINE_PAGE) {
      const after = page.timeline.at(-1)!.sequence + 1;
      if (after < range.before) {
        this.ranges.splice(index + 1, 0, { ...range, first: after });
        range.before = after;
      }
    }
    range.offline = false;
  }

  private async load(range?: HistoryRange, fromEnd = false) {
    const before = range?.before ?? this.cursor;
    if (before === null || (range?.items && !range.refresh)) return;
    this.requested.add(before);
    if (this.loading.has(before) || this.failures.has(before)) return;

    const updates = new Map<string, ConversationItem>();
    this.loading.set(before, updates);
    let page: HistoryPage;
    try {
      page = range && !range.offline
        ? await this.readRange(range)
        : await this.client.request("session.history", {
            sessionId: this.tail.session.id, before,
            ...(range && { limit: OFFLINE_PAGE }),
            ...(range && !fromEnd && { after: range.first - 1 }),
          });
    } catch (error) {
      if (this.loading.get(before) !== updates) return;
      this.loading.delete(before);
      if (this.requested.has(before)) {
        this.failures.set(before, errorText(error));
        this.changed();
      }
      return;
    }
    // A new subscription invalidates the old read, even at the same cursor.
    if (this.loading.get(before) !== updates) return;
    this.loading.delete(before);
    if (range?.offline) this.splitOfflineRange(range, page, fromEnd);
    const first = range?.first ?? page.timeline[0]?.sequence ?? before;
    const items = mergeConversationItems(
      page.timeline.filter(item => item.sequence >= first),
      [...updates.values()].filter(item => item.sequence >= first && item.sequence < (range?.before ?? before)),
    );
    if (range) {
      Object.assign(range, pageContent(items), { refresh: false });
    } else {
      this.cursor = page.historyBefore;
      if (page.timeline.length) this.ranges.unshift({
        first, before, ...pageContent(items), height: page.timeline.length * 56,
      });
    }
    this.changed();
  }

  revealedPages() {
    // Copy is an explicit read. It must not repopulate the reader's working set.
    const tail = this.tail;
    const first = this.ranges[0]?.first ?? tail.historyBefore ?? tail.items[0]?.sequence;
    return () => this.readRevealed(tail, first);
  }

  private async *readRevealed(tail: SessionState, first?: number) {
    if (first === undefined) return;
    const activeBeforeHistory = tail.items.filter((item) => item.sequence < first);
    if (activeBeforeHistory.length) yield activeBeforeHistory;
    if (tail.historyBefore !== null) yield* this.readForward(first, tail.historyBefore);
    yield tail.items.filter((item) => item.sequence >= (tail.historyBefore ?? 0));
  }

  // The reader's row can roll out of the live tail while its pane is detached.
  holdReadingRow = (sequence: number | undefined) => {
    this.readingSequence = sequence;
  };

  // A failed cursor stays failed until retry, re-entry or a fresh subscription.
  // Updating text in a visible row does not create a new read.
  setViewport(view?: HistoryWindow) {
    const oldError = this.error;
    this.requested.clear();
    let trimmed = false;
    if (view) {
      this.protect(view);
      const retained = this.trim();
      trimmed = retained.trimmed;
      for (const [page, edge] of view.near) void this.load(page, edge === "end");
      // Folded pages can advance the cursor without another scroll event.
      if (view.earlier) void this.load();
      // A retained page can acquire visible output while disconnected,
      // even when none of its previous rows are on screen.
      for (const page of retained.refresh) void this.load(page);
    }
    for (const key of this.failures.keys()) if (!this.requested.has(key)) this.failures.delete(key);
    if (trimmed || this.error !== oldError) this.changed();
  }

  private protect({ near, pinned }: HistoryWindow) {
    // Retain the adjacent page on each side for ordinary wheel scrolling.
    const keep = new Set(pinned);
    for (const [index, page] of this.ranges.entries()) {
      if (!near.has(page)) continue;
      keep.add(page);
      if (index > 0) keep.add(this.ranges[index - 1]!);
      if (index + 1 < this.ranges.length) keep.add(this.ranges[index + 1]!);
    }
    this.protectedPages = keep;
  }

  private trim() {
    // Rollover also happens in hidden tabs, where no viewport effect is running.
    // A gap after the old live tail must not evict it before the viewport
    // protects both sides of the current page boundary.
    const newest = this.ranges.findLast(page => !page.offline);
    const sequence = this.readingSequence;
    const refresh: HistoryRange[] = [];
    let trimmed = false;
    for (const page of this.ranges) {
      if (!page.items) continue;
      const holdsReader = sequence !== undefined && page.first <= sequence && sequence < page.before;
      if (page === newest || this.protectedPages.has(page) || holdsReader) {
        if (page.refresh) refresh.push(page);
      } else {
        page.items = undefined;
        trimmed = true;
      }
    }
    return { trimmed, refresh };
  }
}
