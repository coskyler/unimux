import { ArrowDown } from "lucide-react";
import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { SessionState } from "../../agentClient/session";
import { useAgentClient } from "../../agentClient/context";
import { errorText } from "../../agentClient/client";
import { Button } from "../../design/Button";
import { projectTranscriptWindow } from "./transcriptWindow";
import { createTranscriptLayoutSizes, ItemLayoutSizesContext } from "./transcriptLayout";
import { TimelineItem } from "./TimelineItem";
import { WorkDisclosure } from "./WorkDisclosure";
import { TranscriptHistory } from "./transcriptHistory";
import { useTranscriptReveal } from "./useTranscriptReveal";
import { useTimelineScroll } from "./useTimelineScroll";

export interface TranscriptHandle {
  reviewRequest(): void;
}
const emptySubscription = () => () => {};
const emptySnapshot = () => 0;

export function Transcript({
  ref,
  messages,
  data,
  live,
  stopping,
  sending,
  visible,
  onError,
  stopTurn,
  activeSignInFailure,
}: {
  ref: RefObject<TranscriptHandle | null>;
  messages: RefObject<HTMLDivElement | null>;
  data?: SessionState;
  live: boolean;
  stopping: boolean;
  sending: boolean;
  visible: boolean;
  onError(message: string | undefined): void;
  stopTurn(): void;
  activeSignInFailure?: string;
}) {
  const client = useAgentClient();
  const [layoutSizesFor] = useState(createTranscriptLayoutSizes);
  const history = useMemo(
    () => data && new TranscriptHistory(client, data),
    [client, data?.session.id, data?.snapshotSequence],
  );
  useLayoutEffect(() => history?.follow(), [history]);
  const syncScroll = useRef<() => void>(undefined);
  const subscribe = useCallback(
    (notify: () => void) =>
      history
        ? history.subscribe(() => {
            syncScroll.current?.();
            notify();
          })
        : emptySubscription(),
    [history],
  );
  const revision = useSyncExternalStore(subscribe, history?.snapshot ?? emptySnapshot);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const { rows, pendingIds, retainedItems } = useMemo(() => {
    return projectTranscriptWindow(data, history?.pages ?? [], expanded, { live, stopping, sending });
  }, [history, revision, data, expanded, live, stopping, sending]);
  const scroll = useTimelineScroll(rows, history, visible, live, onError, syncScroll);
  const revealed = useTranscriptReveal(scroll.viewport, visible, rows.length > 0, !!data);
  const reviewed = useRef<string>(undefined);
  useImperativeHandle(ref, () => ({
    reviewRequest() {
      const id = pendingIds[(pendingIds.indexOf(reviewed.current ?? "") + 1) % pendingIds.length];
      if (!id) return;
      reviewed.current = id;
      scroll.virtual.scrollToIndex(
        rows.findIndex((row) => row.id === id),
        { align: "start" },
      );
      requestAnimationFrame(() =>
        scroll.viewport.current
          ?.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(id)}"]`)
          ?.focus({ preventScroll: true }),
      );
    },
  }));
  const foldAnchor = useRef<{ id: string; y: number }>(undefined);
  const toggle = useCallback((id: string, node: HTMLElement) => {
    foldAnchor.current = { id, y: node.getBoundingClientRect().top };
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  useLayoutEffect(() => {
    const anchor = foldAnchor.current,
      list = scroll.viewport.current;
    if (!anchor || !list) return;
    foldAnchor.current = undefined;
    const node = list.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(anchor.id)}"]`);
    if (node) list.scrollTop += node.getBoundingClientRect().top - anchor.y;
  }, [expanded]);
  function copyAll(event: React.ClipboardEvent<HTMLDivElement>) {
    const region = messages.current,
      selection = document.getSelection();
    if (!region || !history || !data || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (
      range.startContainer !== region ||
      range.endContainer !== region ||
      range.startOffset !== 0 ||
      range.endOffset !== region.childNodes.length
    )
      return;
    const incomplete = new Set(Array.from(region.querySelectorAll("[data-incomplete-body]"),
      node => node.closest<HTMLElement>("[data-transcript-key]")?.dataset.transcriptKey));
    if (!incomplete.size && rows.every(row => row.entry) && rows.length === scroll.mounted.length) return;
    event.preventDefault();
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      onError("This browser cannot copy the full transcript to the clipboard.");
      return;
    }
    const rendered = new Map(
      Array.from(region.querySelectorAll<HTMLElement>("[data-chat-row]"))
        .filter(node => !incomplete.has(node.dataset.chatRow))
        .map(node => [node.dataset.chatRow!, node.innerText]),
    );
    const text = import("./copyTranscript").then((module) =>
      module.copyRevealedText(history, client, data, expanded, rendered),
    );
    // WebKit requires clipboard.write to run during the original copy gesture.
    void navigator.clipboard
      .write([new ClipboardItem({ "text/plain": text })])
      .catch((e) => onError(errorText(e)));
  }
  return (
    <div className="agent-transcript-region" data-retained-items={retainedItems}>
      <div
        className="agent-transcript scroll-y scroll-isolated"
        role="region"
        aria-label="Conversation"
        tabIndex={rows.length ? 0 : -1}
        ref={scroll.viewport}
        onScroll={scroll.onScroll}
      >
        {(!!rows.length || history?.before != null) && (
          <div
            className="agent-lane agent-transcript-messages"
            ref={messages}
            onCopy={copyAll}
            data-selectable
            tabIndex={-1}
            style={{
              visibility: revealed ? undefined : "hidden",
              height: scroll.virtual.getTotalSize(),
              // Even a fully folded page can scroll upward to reveal earlier history.
              minHeight: history?.before != null ? "calc(100% + 2px)" : undefined,
            }}
          >
            {scroll.mounted.map((item) => {
              const row = rows[item.index]!,
                entry = row.entry;
              const activeRequest =
                entry?.kind === "item" &&
                entry.item.type === "request.opened" &&
                entry.item.request.turnId !== null &&
                entry.item.request.turnId === data?.session.turnId;
              return (
                <div
                  key={row.id}
                  ref={entry ? scroll.virtual.measureElement : undefined}
                  data-index={item.index}
                  data-transcript-key={row.id}
                  className="agent-transcript-row"
                  style={{ transform: `translateY(${item.start}px)`, height: row.spacerHeight }}
                >
                  {entry?.kind === "work" ? (
                    <WorkDisclosure header={entry} visible={visible && live} onToggle={toggle} />
                  ) : (
                    entry && (
                      <ItemLayoutSizesContext value={layoutSizesFor(entry.item)}>
                        <TimelineItem
                          item={entry.item}
                          nested={entry.nested}
                          blocked={entry.blocked}
                          online={live}
                          stopping={!!activeRequest && stopping}
                          stopTurn={activeRequest ? stopTurn : undefined}
                          activeSignInFailure={activeSignInFailure}
                        />
                      </ItemLayoutSizesContext>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {scroll.canJumpToLatest && (
        <div className="agent-jump">
          <Button onClick={scroll.jumpToLatest}>
            <ArrowDown size={13} aria-hidden="true" />
            Jump to latest
          </Button>
        </div>
      )}
    </div>
  );
}
