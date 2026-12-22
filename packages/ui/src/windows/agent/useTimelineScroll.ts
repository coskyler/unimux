import { flushSync } from "react-dom";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import { contributesToPageHeight, type TranscriptRow } from "./transcriptWindow";
import type { HistoryRange, TranscriptHistory } from "./transcriptHistory";
import { GAP, layoutRows, measureReadingBlock, readingAnchor, targetDistance, type Anchor, type Position, type RowSize } from "./transcriptGeometry";

const BUFFER_PANES = 3;
// A flick can travel several thousand pixels even in a short split pane.
const MIN_PREFETCH_PX = 10_000;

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
) {
  const region = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [sizes] = useState(() => new Map<string, RowSize>());
  const position = useRef<Position>({ anchor: null, distance: 0, height: 0 });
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
  const distance = targetDistance(layout, position.current);
  const top = Math.max(0, layout.total - height - distance);
  const start = top - BUFFER_PANES * height;
  const end = top + (1 + BUFFER_PANES) * height;
  const mounted = layout.items.filter(
    (item) => (item.rangeEnd >= start && item.start <= end) || pinnedIndices.has(item.index),
  );
  const inView = mounted.filter((item) => item.end > top && item.start < top + height);
  const loadingHistory = inView.length > 0 && inView.every(({ row }) => !row.entry);
  const canJumpToLatest = distance > 1;

  function hold(anchor: Anchor | null) {
    position.current.anchor = anchor;
    const entry = anchor && layout.byId.get(anchor.id)?.row.entry;
    history?.holdReadingRow(entry?.kind === "item" ? entry.item.sequence : entry?.sequence);
  }

  const layoutRef = useRef(layout);
  // A resize or eviction can clamp the native offset before React commits.
  // Interpret actual movement against the last committed geometry only.
  const capture = useEffectEvent(() => {
    const list = viewport.current;
    const state = position.current;
    if (!visible || !list?.clientHeight || state.height !== list.clientHeight) return false;
    const max = Math.max(0, list.scrollHeight - list.clientHeight);
    const next = Math.min(max, Math.max(0, -list.scrollTop));
    if (next === Math.min(state.distance, max)) return false;
    state.distance = next;
    hold(next === 0 ? null : readingAnchor(layoutRef.current, next, state.height));
    return true;
  });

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
    const { anchor } = position.current;
    for (const el of elements.current) {
      const id = el.dataset.transcriptKey!;
      const previous = sizes.get(id);
      const rect = el.getBoundingClientRect();
      if (!rect.height || !rect.width) continue;
      const { width, top } = rect;
      let height = rect.height;
      // A metadata preview isn't a new measurement of the full reply.
      // CSS releases the minimum as soon as rendering finishes or fails.
      const reserved = el.style.getPropertyValue("--agent-body-height");
      if (reserved && (width !== previous?.width || !el.querySelector('[data-incomplete-body="loading"]'))) {
        el.style.removeProperty("--agent-body-height");
        height = el.getBoundingClientRect().height;
      } else if (previous?.width === width && height < previous.height && el.querySelector('[data-incomplete-body="loading"]')) {
        height = previous.height;
        el.style.setProperty("--agent-body-height", height + "px");
      }
      if (anchor?.id === id && measureReadingBlock(anchor, el, top)) changed = true;
      if (previous?.height !== height || previous.width !== width) {
        sizes.set(id, { width, height });
        changed = true;
      }
    }
    return changed;
  }

  const resize = useEffectEvent(() => {
    const list = viewport.current;
    const height = region.current?.clientHeight;
    if (!visible || !list || !height) return;
    // The dock can temporarily disappear during a React commit. Only resize
    // the scrollport to the final region, so WebKit cannot clamp it mid-commit.
    if (height !== list.clientHeight) list.style.height = height + "px";
    const moved = capture();
    if (measureRows()) flushSync(remeasure);
    else if (moved || position.current.height !== list.clientHeight) flushSync(refresh);
  });

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!visible || !list || !region.current) return;
    list.style.height = region.current.clientHeight + "px";
    const resizeObserver = new ResizeObserver(resize);
    observer.current = resizeObserver;
    resizeObserver.observe(region.current);
    for (const row of elements.current) resizeObserver.observe(row);
    const scroll = () => {
      if (capture()) flushSync(refresh);
    };
    list.addEventListener("scroll", scroll);
    return () => {
      restoring.current = true;
      list.removeEventListener("scroll", scroll);
      resizeObserver.disconnect();
      observer.current = null;
    };
  }, [visible]);

  useLayoutEffect(() => {
    const list = viewport.current;
    if (!visible || !list?.clientHeight || !rows.length) return;
    const state = position.current;
    const moved = !restoring.current && capture();
    restoring.current = false;
    layoutRef.current = layout;
    const resized = state.height !== list.clientHeight;
    state.height = list.clientHeight;
    const target = targetDistance(layout, state);
    // Never write for growth above the reader. Even a redundant scrollTop
    // assignment can swallow part of an in-flight WebKit wheel gesture.
    if (Math.abs(list.scrollTop + target) > 0.5) list.scrollTop = -target;
    state.distance = -list.scrollTop;
    if (state.anchor && (!layout.byId.has(state.anchor.id) ||
        layout.byId.get(state.anchor.id)?.row.stickyThrough !== undefined)) {
      hold(readingAnchor(layout, state.distance, state.height));
    }
    if (measureRows()) remeasure();
    else if (moved || resized) refresh();
  }, [layout, visible, motion]);

  // Fill the buffer by visible distance. A page of folded work can advance
  // the cursor without moving the scrollbar or producing another scroll event.
  const before = history?.before;
  const needsEarlier = canLoad && start <= 0 && before != null;
  useEffect(() => {
    if (needsEarlier && history && viewport.current?.clientHeight)
      void history.load().catch((error) => onError(errorText(error)));
  }, [history, before, needsEarlier]);

  // Start requests for the visible gaps before prefetching either side.
  const near = new Set<HistoryRange>();
  for (const { row } of inView) if (row.page) near.add(row.page);
  const pinned = new Set<HistoryRange>();
  const above = new Set<HistoryRange>();
  // Fetch evicted data ahead of the DOM window, giving the transport time
  // to return a page before fast scrolling can expose its placeholder.
  const prefetch = Math.max(MIN_PREFETCH_PX, BUFFER_PANES * height);
  for (const item of layout.items) {
    const page = item.row.page;
    if (!page) continue;
    if (page.offline && item.start + item.end < 2 * top + height) above.add(page);
    if (item.end >= start - prefetch && item.start <= end + prefetch) near.add(page);
    // Keep the sticky control's page without pulling its distant neighbors back in.
    else if (pinnedIndices.has(item.index) || (item.rangeEnd >= start && item.start <= end)) pinned.add(page);
  }
  const loadKey = [...near]
    .filter((page) => !page.items || page.refresh)
    .map((page) => page.before)
    .join(",");
  const keepKey = [near, pinned].map(pages => [...pages].map(page => page.before).join(",")).join("|");
  useEffect(() => {
    if (!history || !canLoad || !viewport.current?.clientHeight) return;
    let active = true;
    const fail = (e: unknown) => {
      if (active) onError(errorText(e));
    };
    for (const page of near) if (!page.items || page.refresh) void history.load(page, above.has(page)).catch(fail);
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
    hold(id ? { id, inset } : null);
    refresh();
  }

  return { region, viewport, needsEarlier, mounted, total: layout.total, measure, loadingHistory, canJumpToLatest, navigate };
}
