import { defaultRangeExtractor, observeElementOffset, observeElementRect, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import type { TranscriptRow } from "./transcriptWindow";
import type { HistoryRange, TranscriptHistory } from "./transcriptHistory";

const GAP = 13;
const BUFFER_PANES = 2;
const END_THRESHOLD = 32;

function renderWindow(virtual: Virtualizer<HTMLDivElement, HTMLDivElement>) {
  const height = virtual.scrollRect?.height ?? 0;
  const top = Math.max(0, Math.min(virtual.scrollOffset ?? 0, virtual.getTotalSize() - height));
  const start = top - BUFFER_PANES * height;
  const first = virtual.getVirtualItemForOffset(start);
  const last = virtual.getVirtualItemForOffset(top + (1 + BUFFER_PANES) * height);
  return {
    startIndex: first && first.end < start ? first.index + 1 : first?.index ?? 0,
    endIndex: last?.index ?? -1,
  };
}

function awayFromLatest(list: HTMLDivElement) {
  const end = list.scrollHeight - list.clientHeight;
  // Even a short folded page has a distinct top from which to request history.
  return end > 0 && end - list.scrollTop > Math.min(END_THRESHOLD, end / 2);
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
            Array.from(node.querySelectorAll<HTMLMediaElement>("video, audio")).some((media) => !media.paused && !media.ended),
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
  const [canJumpToLatest, setCanJumpToLatest] = useState(false);
  const readingRow = useRef<{ id: string; inset: number; clampedAt?: number } | null>(null);
  const needsRestore = useRef(true);
  const canLoad = visible && live;
  const pins = useInteractionPins(viewport);
  const pinnedIndices = useMemo(
    () =>
      rows.flatMap((row, index) => {
        const item = row.entry?.kind === "item" ? row.entry.item : undefined;
        // A pending form owns unsent field values until the provider resolves it.
        const form = item?.type === "request.opened" && !item.resolution && item.request.kind === "form";
        return form || pins.includes(row.id) ? [index] : [];
      }),
    [pins, rows],
  );
  const [, refreshWindow] = useReducer((version: number) => version + 1, 0);
  const key = useCallback((i: number) => rows[i]!.id, [rows]);
  const virtual = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    // Observe the viewport only while it has a visible layout.
    getScrollElement: () => (visible ? viewport.current : null),
    getItemKey: key,
    estimateSize: (i) => (rows[i]!.entry ? 53 : rows[i]!.spacerHeight!),
    gap: GAP,
    paddingStart: 17,
    paddingEnd: GAP,
    overscan: 0,
    anchorTo: "end",
    // This hook owns following and restoration. TanStack still anchors prepended rows.
    scrollEndThreshold: -1,
    observeElementRect: (instance, notify) => observeElementRect(instance, rect => {
      notify(rect);
      syncRenderWindow(instance);
      if (!needsRestore.current && rect.height > 0) restorePosition();
    }),
    observeElementOffset: useCallback(
      (instance, callback) => {
        let lastOffset = instance.scrollElement?.scrollTop ?? 0;
        // A page may arrive after wheel input but before the browser dispatches scroll.
        syncScroll.current = () => {
          const list = instance.scrollElement;
          if (list?.clientHeight && list.scrollTop !== instance.scrollOffset) callback(list.scrollTop, false);
        };
        const unsubscribe = observeElementOffset(instance, (offset, scrolling) => {
          if (scrolling) onScroll(offset < lastOffset);
          lastOffset = offset;
          callback(offset, scrolling);
          syncRenderWindow(instance);
        });
        return () => {
          syncScroll.current = undefined;
          unsubscribe?.();
        };
      },
      [syncScroll],
    ),
    rangeExtractor: (range): number[] => {
      const indices = defaultRangeExtractor({ ...range, ...bounds });
      return pinnedIndices.length ? [...new Set([...indices, ...pinnedIndices])].sort((a, b) => a - b) : indices;
    },
  });
  const bounds = renderWindow(virtual);
  // TanStack can skip notifying when scrolling or resizing inside one tall row.
  const syncRenderWindow = useEffectEvent((instance: Virtualizer<HTMLDivElement, HTMLDivElement>) => {
    const next = renderWindow(instance);
    if (next.startIndex !== bounds.startIndex || next.endIndex !== bounds.endIndex) refreshWindow();
  });
  useLayoutEffect(() => {
    // A late resize above the reader must be compensated even during an upward scroll.
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (row, _delta, instance) =>
      row.end <= (instance.scrollOffset ?? 0);
  }, [virtual]);
  const mounted = virtual.getVirtualItems();
  const totalSize = virtual.getTotalSize();

  function readingOffset() {
    const anchor = readingRow.current;
    if (!anchor) return;
    const index = rows.findIndex((row) => row.id === anchor.id);
    const measurement = virtual.measurementsCache[index];
    if (measurement) return measurement.start + Math.min(anchor.inset, measurement.size - 1);
  }

  const restorePosition = useEffectEvent(() => {
    const list = viewport.current;
    if (!visible || !list?.clientHeight || !rows.length) return;
    const anchor = readingRow.current;
    if (anchor) {
      const target = readingOffset();
      if (target === undefined) return;
      const max = list.scrollHeight - list.clientHeight;
      const top = Math.min(target, max);
      anchor.clampedAt = target > max + 1 ? max : undefined;
      if (Math.abs(list.scrollTop - top) > 1) list.scrollTop = top;
    } else {
      list.scrollTop = list.scrollHeight;
    }
    // Moving the same pane element can reset scrollTop without a scroll event.
    syncScroll.current?.();
    setCanJumpToLatest(awayFromLatest(list));
  });

  useLayoutEffect(() => {
    if (!visible) {
      needsRestore.current = true;
      return;
    }
    if (!rows.length || !viewport.current?.clientHeight) return;
    if (needsRestore.current) {
      needsRestore.current = false;
      restorePosition();
    } else if (!readingRow.current && viewport.current.scrollTop + 1 < (virtual.scrollOffset ?? 0)
      && viewport.current.scrollTop + viewport.current.clientHeight + 1 < viewport.current.scrollHeight) {
      // WebKit can apply a wheel offset before delivering its scroll event.
      onScroll(true);
    } else if (!readingRow.current || readingRow.current.clampedAt !== undefined) {
      restorePosition();
    } else {
      setCanJumpToLatest(awayFromLatest(viewport.current));
    }
  }, [rows, virtual, visible, totalSize, virtual.scrollRect?.height]);

  const near = new Set<HistoryRange>();
  const pinned = new Set<HistoryRange>();
  for (const item of mounted) {
    const page = rows[item.index]?.page;
    if (!page) continue;
    if (item.index >= bounds.startIndex && item.index <= bounds.endIndex) near.add(page);
    if (pinnedIndices.includes(item.index)) pinned.add(page);
  }
  const loadKey = [...near]
    .filter((page) => !page.items)
    .map((page) => page.before)
    .join(",");
  const keepKey = [...near, ...pinned].map((page) => page.before).join(",");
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

  const measurements = virtual.measurementsCache;
  useLayoutEffect(() => {
    // Keep only page-level geometry when payloads and individual row measurements leave the window.
    const totals = new Map<HistoryRange, number>();
    const currentKeys = new Set(rows.map((row) => row.id));
    for (const measurement of measurements) {
      const row = rows[measurement.index];
      if (row?.entry && row.page) totals.set(row.page, (totals.get(row.page) ?? -GAP) + measurement.size + GAP);
    }
    for (const [page, height] of totals) page.height = height;
    for (const id of virtual.itemSizeCache.keys())
      if (!currentKeys.has(String(id))) virtual.itemSizeCache.delete(id);
  }, [rows, measurements, virtual]);

  const onScroll = useEffectEvent((upward: boolean) => {
    const list = viewport.current;
    if (!visible || needsRestore.current || !list?.clientHeight) return;
    // A browser clamp can dispatch scroll before the viewport resize is delivered.
    if (list.clientHeight !== virtual.scrollRect?.height || list.clientWidth !== virtual.scrollRect?.width) return;
    const away = awayFromLatest(list);
    setCanJumpToLatest(away);
    const max = list.scrollHeight - list.clientHeight;
    const anchor = readingRow.current;
    if (anchor && (list.scrollTop >= max - 1 || list.scrollTop === anchor.clampedAt)) {
      const target = readingOffset();
      if (target !== undefined && target > max + 1) {
        anchor.clampedAt = list.scrollTop;
        return;
      }
    }
    let row = max - list.scrollTop > 1 ? virtual.getVirtualItemForOffset(list.scrollTop) : undefined;
    // In the gap between rows, anchor the first row the reader can see.
    if (row && row.end <= list.scrollTop) row = virtual.measurementsCache[row.index + 1] ?? row;
    const entry = row && rows[row.index]?.entry;
    readingRow.current = row ? { id: String(row.key), inset: list.scrollTop - row.start } : null;
    history?.holdReadingRow(entry?.kind === "item" ? entry.item.sequence : entry?.sequence);
    if (upward && canLoad && history?.before != null && list.scrollTop < max && list.scrollTop <= BUFFER_PANES * list.clientHeight) {
      void history.load().catch((error) => onError(errorText(error)));
    }
  });
  function jumpToLatest() {
    readingRow.current = null;
    history?.holdReadingRow(undefined);
    setCanJumpToLatest(false);
    virtual.scrollToEnd();
  }
  return { viewport, virtual, mounted, canJumpToLatest, jumpToLatest };
}
