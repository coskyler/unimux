import { defaultRangeExtractor, observeElementOffset, observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import type { TranscriptRow } from "./transcriptWindow";
import type { HistoryRange, TranscriptHistory } from "./transcriptHistory";

const GAP = 13;
const PREFETCH = 300;
const END_THRESHOLD = 32;

function awayFromLatest(list: HTMLDivElement) {
  return list.scrollHeight - list.clientHeight - list.scrollTop > END_THRESHOLD;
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
  const detached = readingRow.current !== null;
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
  const key = useCallback((i: number) => rows[i]!.id, [rows]);
  const virtual = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    // Dockview detaches hidden panels. Let TanStack reattach its observers
    // and reapply its offset when the same DOM node becomes visible again.
    getScrollElement: () => (visible ? viewport.current : null),
    getItemKey: key,
    estimateSize: (i) => (rows[i]!.entry ? 53 : rows[i]!.spacerHeight!),
    gap: GAP,
    paddingStart: 17,
    paddingEnd: GAP,
    overscan: 6,
    anchorTo: "end",
    followOnAppend: true,
    // While reading history, a partially measured resize batch can briefly appear to reach the end.
    scrollEndThreshold: detached ? -1 : END_THRESHOLD,
    observeElementRect: (instance, notify) => observeElementRect(instance, rect => {
      notify(rect);
      if (!needsRestore.current && rect.height > 0) restorePosition();
    }),
    observeElementOffset: useCallback(
      (instance, callback) => {
        // A page may arrive after wheel input but before the browser dispatches scroll.
        syncScroll.current = () => {
          const list = instance.scrollElement;
          if (list?.clientHeight && list.scrollTop !== instance.scrollOffset) callback(list.scrollTop, false);
        };
        const unsubscribe = observeElementOffset(instance, callback);
        return () => {
          syncScroll.current = undefined;
          unsubscribe?.();
        };
      },
      [syncScroll],
    ),
    rangeExtractor: useCallback(
      (range) => [...new Set([...defaultRangeExtractor(range), ...pinnedIndices])].sort((a, b) => a - b),
      [pinnedIndices],
    ),
  });
  useLayoutEffect(() => {
    // A late resize above the reader must be compensated even during an upward scroll.
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (row, _delta, instance) =>
      row.end <= (instance.scrollOffset ?? 0);
  }, [virtual]);
  const mounted = virtual.getVirtualItems();
  const totalSize = virtual.getTotalSize();
  const element = viewport.current;
  const atEndBeforeCommit = !detached && element && element.clientHeight > 0 &&
    !awayFromLatest(element);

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
      if (!readingRow.current) virtual.scrollToEnd();
      restorePosition();
    } else if (atEndBeforeCommit || readingRow.current?.clampedAt !== undefined) {
      restorePosition();
    } else {
      setCanJumpToLatest(awayFromLatest(viewport.current));
    }
  }, [rows, virtual, visible, totalSize, virtual.scrollRect?.height]);

  const list = viewport.current;
  const offset = list?.scrollTop ?? 0;
  const near = new Set<HistoryRange>();
  const pinned = new Set<HistoryRange>();
  for (const item of mounted) {
    const page = rows[item.index]?.page;
    if (!page) continue;
    if (item.end >= offset - PREFETCH && item.start <= offset + (list?.clientHeight ?? 0) + PREFETCH)
      near.add(page);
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

  const onScroll = () => {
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
    const remaining = max - list.scrollTop;
    let row = away ? virtual.getVirtualItemForOffset(list.scrollTop) : undefined;
    // In the gap between rows, anchor the first row the reader can see.
    if (row && row.end <= list.scrollTop) row = virtual.measurementsCache[row.index + 1] ?? row;
    const entry = row && rows[row.index]?.entry;
    readingRow.current = row ? { id: String(row.key), inset: list.scrollTop - row.start } : null;
    history?.holdReadingRow(entry?.kind === "item" ? entry.item.sequence : entry?.sequence);
    if (canLoad && history?.before != null && list.scrollTop <= PREFETCH && remaining >= 1) {
      void history.load().catch((error) => onError(errorText(error)));
    }
  };
  function jumpToLatest() {
    readingRow.current = null;
    history?.holdReadingRow(undefined);
    setCanJumpToLatest(false);
    virtual.scrollToEnd();
  }
  return { viewport, virtual, mounted, canJumpToLatest, onScroll, jumpToLatest };
}
