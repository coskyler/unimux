import { mergeConversationItems, type ConversationItem } from "@unimux/daemon-protocol";
import type { AgentClient } from "../../agentClient/client";
import type { SessionState } from "../../agentClient/session";
import { foldedWorkId } from "./timelineModel";

export interface HistoryRange {
  first: number;
  before: number;
  height: number;
  foldedInto?: string;
  items?: readonly ConversationItem[];
}

// Each tab keeps its own cursors and layout metadata when it evicts a page.
export class TranscriptHistory {
  private ranges: HistoryRange[] = [];
  private cursor: number | null;
  private tail: SessionState;
  private listeners = new Set<() => void>();
  private loading = new Map<number, { promise: Promise<void>; updates: Map<string, ConversationItem> }>();
  private protectedPages = new Set<HistoryRange>();
  private readingSequence?: number;
  private revision = 0;
  private disposed = false;

  constructor(
    private client: AgentClient,
    state: SessionState,
  ) {
    this.cursor = state.historyBefore;
    this.tail = state;
  }

  get pages(): readonly HistoryRange[] {
    return this.ranges;
  }
  get before() {
    return this.cursor;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.revision;
  private changed() {
    this.revision++;
    for (const fn of this.listeners) fn();
  }

  follow() {
    this.disposed = false;
    const update = () => {
      const next = this.client.getSession(this.tail.session.id).data;
      if (!next || this.tail === next || next.snapshotSequence !== this.tail.snapshotSequence) return;
      let changed = false;
      if (next.historyBefore !== null && next.historyBefore !== this.tail.historyBefore) {
        const before = next.historyBefore;
        const items = this.tail.items.filter(
          (row) => row.sequence >= (this.tail.historyBefore ?? 0) && row.sequence < before,
        );
        if (items.length) {
          this.ranges.push({ first: items[0]!.sequence, before, items, height: items.length * 56 });
          this.trim();
          changed = true;
        }
      }
      const item = next.lastChange;
      if (item && item !== this.tail.lastChange && item.sequence < (next.historyBefore ?? 0)) {
        for (const [before, request] of this.loading) {
          if (item.sequence < before) request.updates.set(item.id, item);
        }
        const page = this.ranges.findLast(
          (range) => range.items && range.first <= item.sequence && item.sequence < range.before,
        );
        if (page?.items) {
          page.items = mergeConversationItems(page.items, [item]);
          changed = true;
        }
      }
      this.tail = next;
      if (changed) this.changed();
    };
    const release = this.client.follow(this.tail.session.id, update);
    update();
    return () => {
      this.disposed = true;
      release();
    };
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

  load(range?: HistoryRange): Promise<void> {
    const before = range?.before ?? this.cursor;
    if (before === null || range?.items) return Promise.resolve();
    const pending = this.loading.get(before);
    if (pending) return pending.promise;
    const updates = new Map<string, ConversationItem>();
    const read = range
      ? this.readRange(range)
      : this.client.request("session.history", { sessionId: this.tail.session.id, before });
    const request = read
      .then((page) => {
        if (this.disposed) return;
        const first = range?.first ?? page.timeline[0]?.sequence ?? before;
        const items = mergeConversationItems(
          page.timeline,
          [...updates.values()].filter((item) => item.sequence >= first),
        );
        if (range) range.items = items;
        else {
          if (before !== this.cursor) return;
          this.cursor = page.historyBefore;
          if (page.timeline.length)
            this.ranges.unshift({
              first,
              before,
              items,
              height: page.timeline.length * 56,
            });
        }
        this.changed();
      })
      .finally(() => this.loading.delete(before));
    this.loading.set(before, { promise: request, updates });
    return request;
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
  holdReadingRow(sequence: number | undefined) {
    this.readingSequence = sequence;
  }

  retain(near: ReadonlySet<HistoryRange>, pinned: ReadonlySet<HistoryRange>) {
    // Retain the adjacent page on each side for ordinary wheel scrolling.
    const keep = new Set(pinned);
    for (const [index, page] of this.ranges.entries()) {
      if (!near.has(page)) continue;
      keep.add(page);
      if (index > 0) keep.add(this.ranges[index - 1]!);
      if (index + 1 < this.ranges.length) keep.add(this.ranges[index + 1]!);
    }
    this.protectedPages = keep;
    if (this.trim()) this.changed();
  }

  private trim() {
    // Rollover also happens in hidden tabs, where no viewport effect is running.
    const newest = this.ranges.at(-1);
    const sequence = this.readingSequence;
    let changed = false;
    for (const page of this.ranges) {
      const holdsReader = sequence !== undefined && page.first <= sequence && sequence < page.before;
      if (page.items && page !== newest && !this.protectedPages.has(page) && !holdsReader) {
        page.foldedInto = foldedWorkId(page.items, this.tail.session.turnId);
        page.items = undefined;
        changed = true;
      }
    }
    return changed;
  }
}
