import { flushSync } from "react-dom";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import { contributesToPageHeight, type TranscriptRow } from "./transcriptWindow";
import type { HistoryRange, TranscriptHistory } from "./transcriptHistory";

const GAP = 13;
const BUFFER_PANES = 3;
// A flick can travel several thousand pixels even in a short split pane.
const MIN_PREFETCH_PX = 10_000;

type Anchor = { id: string; inset: number; page?: HistoryRange };
type Position = { upward: boolean; anchor: Anchor | null; top: number; height: number };

function layoutRows(rows: readonly TranscriptRow[], sizes: Map<string, number>) {
  let total = 17;
  const items = rows.map((row, index) => {
    const start = total;
    // WebKit rounds scrollTop to CSS pixels. Keep row origins on the same
    // grid so repeated measurements above the reader cannot accumulate drift.
    const size = Math.ceil(row.spacerHeight ?? sizes.get(row.id) ?? 53);
    total += size + GAP;
    return { row, index, start, size, end: start + size, rangeEnd: start + size };
  });
  // Sticky controls stay mounted across their range without changing row offsets.
  for (const item of items) {
    if (item.row.stickyThrough !== undefined) item.rangeEnd = items[item.row.stickyThrough]!.end;
  }
  return { items, total };
}

type Layout = ReturnType<typeof layoutRows>;

function atOffset(layout: Layout, offset: number) {
  return layout.items.find((item) => item.end > offset) ?? layout.items.at(-1);
}

function targetTop(layout: Layout, { anchor, height, top }: Position) {
  const max = Math.max(0, layout.total - height);
  if (!anchor) return max;
  const item = layout.items.find((item) => item.row.id === anchor.id);
  // A reloaded spacer expands into individual rows at the same page origin.
  const page = !item && anchor.page && layout.items.find((item) => item.row.page === anchor.page);
  const target = item ? item.start + Math.min(anchor.inset, item.size - 1) : page ? page.start + anchor.inset : top;
  return Math.max(0, Math.min(target, max));
}

function useInteractionPins(viewport: React.RefObject<HTMLDivElement | null>) {
  const [pins, setPins] = useState<string[]>([]);
  useEffect(() => {
    const list = viewport.current;
    if (!list) return;
    const update = () => {
      const selection = document.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      const ids = Array.from(list.querySelectorAll<HTMLElement>("[data-transcript-key]"))
        .filter(
          (node) =>
            node.contains(document.activeElement) ||
            range?.intersectsNode(node) ||
            Array.from(node.querySelectorAll<HTMLMediaElement>("video, audio")).some(
              (media) => !media.paused && !media.ended,
            ),
        )
        .map((node) => node.dataset.transcriptKey!);
      setPins((old) => (old.length === ids.length && old.every((id, i) => id === ids[i]) ? old : ids));
    };
    document.addEventListener("selectionchange", update);
    const events = ["focusin", "focusout", "play", "pause", "ended"];
    for (const event of events) list.addEventListener(event, update, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      for (const event of events) list.removeEventListener(event, update, true);
    };
  }, [viewport]);
  return pins;
}

export function useTimelineScroll(
  rows: readonly TranscriptRow[],
  history: TranscriptHistory | undefined,
  visible: boolean,
  live: boolean,
  onError: (error: string) => void,
  syncScroll: React.RefObject<(() => void) | undefined>,
) {
  const viewport = useRef<HTMLDivElement>(null);
  const [sizes] = useState(() => new Map<string, number>());
  const position = useRef<Position>({ upward: false, anchor: null, top: 0, height: 0 });
  const [motion, refresh] = useReducer((n) => n + 1, 0);
  const [revision, remeasure] = useReducer((n) => n + 1, 0);
  const layout = useMemo(() => layoutRows(rows, sizes), [rows, sizes, revision]);
  const canLoad = visible && live;
  const pins = useInteractionPins(viewport);
  const pinnedIndices = useMemo(
    () =>
      new Set(rows.flatMap((row, index) => {
        const item = row.entry?.kind === "item" ? row.entry.item : undefined;
        // A pending form owns unsent field values until the provider resolves it.
        const form = item?.type === "request.opened" && !item.resolution && item.request.kind === "form";
        return form || pins.includes(row.id) ? [index] : [];
      })),
    [pins, rows],
  );
  const height = position.current.height || 600;
  const top = targetTop(layout, position.current);
  const start = top - BUFFER_PANES * height;
  const end = top + (1 + BUFFER_PANES) * height;
  const mounted = layout.items.filter(
    (item) => (item.rangeEnd >= start && item.start <= end) || pinnedIndices.has(item.index),
  );
  const loadingHistory = mounted.some(({ row, start, end }) => !row.entry && start <= top && end >= top + height);
  const canJumpToLatest = !!position.current.anchor && layout.total - height - top > 1;

  function hold(anchor: Anchor | null) {
    position.current.anchor = anchor;
    const entry = anchor && layout.items.find((item) => item.row.id === anchor.id)?.row.entry;
    history?.holdReadingRow(entry?.kind === "item" ? entry.item.sequence : entry?.sequence);
  }

  function readOffset(offset: number, source = layout) {
    const item = atOffset(source, offset);
    hold(item ? { id: item.row.id, inset: offset - item.start, page: item.row.page } : null);
  }

  // Consume actual browser movement before applying any new layout. A clamp
  // caused by a larger viewport must not change the reader's intended row.
  const capture = useEffectEvent((source = layout) => {
    const list = viewport.current;
    const state = position.current;
    if (!visible || !list?.clientHeight || !state.height) return false;
    const max = Math.max(0, list.scrollHeight - list.clientHeight);
    const offset = Math.min(max, Math.max(0, list.scrollTop));
    if (offset === Math.min(state.top, max)) return false;
    state.upward = offset < state.top;
    state.top = offset;
    if (max - offset <= 1 && !state.upward) hold(null);
    else readOffset(offset, source);
    return true;
  });

  const layoutRef = useRef<Layout>(layout);
  const restoring = useRef(true);
  const observer = useRef<ResizeObserver | null>(null);
  const elements = useRef(new Set<HTMLDivElement>());
  const measure = useCallback((node: HTMLDivElement) => {
    elements.current.add(node);
    // New rows are measured in layout. Start observing after the current resize delivery.
    const frame = requestAnimationFrame(() => observer.current?.observe(node));
    return () => {
      cancelAnimationFrame(frame);
      elements.current.delete(node);
      observer.current?.unobserve(node);
    };
  }, []);

  function measureRows() {
    let changed = false;
    for (const el of elements.current) {
      const id = el.dataset.transcriptKey!;
      const size = el.getBoundingClientRect().height;
      if (size > 0 && sizes.get(id) !== size) {
        sizes.set(id, size);
        changed = true;
      }
    }
    return changed;
  }

  const resize = useEffectEvent(() => {
    const list = viewport.current;
    if (!visible || !list?.clientHeight) return;
    const moved = capture();
    if (measureRows()) flushSync(remeasure);
    else if (moved || position.current.height !== list.clientHeight) flushSync(refresh);
  });

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!visible || !list) return;
    const resizeObserver = new ResizeObserver(resize);
    observer.current = resizeObserver;
    resizeObserver.observe(list);
    for (const row of elements.current) resizeObserver.observe(row);
    const scroll = () => {
      if (capture()) flushSync(refresh);
    };
    list.addEventListener("scroll", scroll);
    syncScroll.current = () => {
      capture(layoutRef.current);
    };
    return () => {
      restoring.current = true;
      list.removeEventListener("scroll", scroll);
      resizeObserver.disconnect();
      observer.current = null;
      syncScroll.current = undefined;
    };
  }, [visible, syncScroll]);

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!visible || !list?.clientHeight || !rows.length) return;
    const state = position.current;
    const moved = !restoring.current && capture(layoutRef.current);
    restoring.current = false;
    layoutRef.current = layout;
    const resized = state.height !== list.clientHeight;
    state.height = list.clientHeight;
    const target = state.anchor ? targetTop(layout, state) : list.scrollHeight - list.clientHeight;
    if (Math.abs(list.scrollTop - target) > 0.5) list.scrollTop = target;
    state.top = list.scrollTop;
    if (state.anchor && !layout.items.some((item) => item.row.id === state.anchor!.id)) readOffset(state.top);
    if (measureRows()) remeasure();
    else if (moved || resized) refresh();
  }, [layout, visible, motion]);

  // Fill the buffer by visible distance. A page of folded work can advance
  // the cursor without moving the scrollbar or producing another scroll event.
  const before = history?.before;
  const needsEarlier = canLoad && position.current.upward && start <= 0;
  useEffect(() => {
    if (needsEarlier && history && before != null && viewport.current?.clientHeight)
      void history.load().catch((error) => onError(errorText(error)));
  }, [history, before, needsEarlier]);

  const near = new Set<HistoryRange>();
  const pinned = new Set<HistoryRange>();
  // Fetch evicted data ahead of the DOM window, giving the transport time
  // to return a page before fast scrolling can expose its placeholder.
  const prefetch = Math.max(MIN_PREFETCH_PX, BUFFER_PANES * height);
  for (const item of layout.items) {
    const page = item.row.page;
    if (!page) continue;
    if (item.end >= start - prefetch && item.start <= end + prefetch) near.add(page);
    // Keep the sticky control's page without pulling its distant neighbors back in.
    else if (pinnedIndices.has(item.index) || (item.rangeEnd >= start && item.start <= end)) pinned.add(page);
  }
  const loadKey = [...near]
    .filter((page) => !page.items)
    .map((page) => page.before)
    .join(",");
  const keepKey = [near, pinned].map(pages => [...pages].map(page => page.before).join(",")).join("|");
  useEffect(() => {
    if (!history || !canLoad || !viewport.current?.clientHeight) return;
    let active = true;
    const fail = (e: unknown) => {
      if (active) onError(errorText(e));
    };
    for (const page of near) if (!page.items) void history.load(page).catch(fail);
    history.retain(near, pinned);
    return () => {
      active = false;
    };
  }, [history, canLoad, loadKey, keepKey, rows]);

  useLayoutEffect(() => {
    const totals = new Map<HistoryRange, number>();
    for (const { row, size } of layout.items) {
      if (!row.page || !contributesToPageHeight(row)) continue;
      totals.set(row.page, (totals.get(row.page) ?? -GAP) + size + GAP);
    }
    for (const [page, height] of totals) page.height = height;
    const keys = new Set(rows.map((row) => row.id));
    for (const id of sizes.keys()) if (!keys.has(id)) sizes.delete(id);
  }, [layout, rows, sizes]);

  function navigate(id?: string, node?: HTMLElement) {
    const inset =
      node && viewport.current ? viewport.current.getBoundingClientRect().top - node.getBoundingClientRect().top : 0;
    restoring.current = true;
    position.current.upward = false;
    hold(id ? { id, inset } : null);
    refresh();
  }

  return { viewport, mounted, total: layout.total, measure, loadingHistory, canJumpToLatest, navigate };
}
