import { ArrowDown } from "lucide-react";
import {
  useEffect,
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
import { OpenWorkDetails } from "./WorkRow";
import { WorkDisclosure } from "./WorkDisclosure";
import { historySnapshot, TranscriptHistory } from "./transcriptHistory";
import { useTranscriptReveal } from "./useTranscriptReveal";
import { useTimelineScroll } from "./useTimelineScroll";

export interface TranscriptHandle {
  reviewRequest(): void;
}
const emptySubscription = () => () => {};
const emptyHistory = historySnapshot([]);
const emptySnapshot = () => emptyHistory;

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
    [client, data?.session.id],
  );
  useLayoutEffect(() => history?.follow(), [history]);
  const snapshot = useSyncExternalStore(history?.subscribe ?? emptySubscription, history?.snapshot ?? emptySnapshot);
  const [openDetails] = useState(() => new Set<string>());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const { rows, pendingIds, retainedItems } = useMemo(() => {
    return projectTranscriptWindow(data, snapshot, expanded, { live, stopping, sending });
  }, [snapshot, data, expanded, live, stopping, sending]);
  const scroll = useTimelineScroll(rows, visible, history?.holdReadingRow);
  const canRead = visible && live;
  useEffect(() => {
    history?.setViewport(canRead && scroll.viewport.current?.clientHeight ? scroll.pages : undefined);
  }, [history, canRead, scroll.viewport, scroll.pages]);
  const filling = canRead && scroll.pages.earlier && snapshot.before !== null && !snapshot.error;
  const revealed = useTranscriptReveal(scroll.viewport, visible, rows.length > 0, !!data, filling);
  const reviewed = useRef<string>(undefined);
  useImperativeHandle(ref, () => ({
    reviewRequest() {
      const id = pendingIds[(pendingIds.indexOf(reviewed.current ?? "") + 1) % pendingIds.length];
      if (!id) return;
      reviewed.current = id;
      scroll.navigate(id);
      requestAnimationFrame(() =>
        scroll.viewport.current
          ?.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(id)}"]`)
          ?.focus({ preventScroll: true }),
      );
    },
  }));
  function toggle(id: string, node: HTMLElement) {
    scroll.navigate(id, node);
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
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
    const details = new Set(openDetails);
    const text = import("./copyTranscript").then((module) =>
      module.copyRevealedText(history, client, data, expanded, rendered, details),
    );
    // WebKit requires clipboard.write to run during the original copy gesture.
    void navigator.clipboard
      .write([new ClipboardItem({ "text/plain": text })])
      .catch((e) => onError(errorText(e)));
  }
  return (
    <div ref={scroll.region} className="agent-transcript-region" data-retained-items={retainedItems}>
      <div
        className="agent-transcript scroll-y scroll-isolated"
        role="region"
        aria-label="Conversation"
        tabIndex={rows.length ? 0 : -1}
        ref={scroll.viewport}
        onLoadCapture={scroll.onContentLoad}
      >
        {(!!rows.length || snapshot.before !== null) && (
          <div
            className="agent-lane agent-transcript-messages"
            ref={messages}
            onCopy={copyAll}
            data-selectable
            tabIndex={-1}
            style={{ visibility: revealed ? undefined : "hidden", height: scroll.total }}
          >
            <OpenWorkDetails value={openDetails}>{scroll.mounted.map((item) => {
              const row = rows[item.index]!,
                entry = row.entry;
              const activeRequest =
                entry?.kind === "item" &&
                entry.item.type === "request.opened" &&
                entry.item.request.turnId !== null &&
                entry.item.request.turnId === data?.session.turnId;
              const disclosure = entry?.kind === "work";
              const content = (
                <div
                  key={row.id}
                  ref={entry ? scroll.measure : undefined}
                  data-index={item.index}
                  data-transcript-key={row.id}
                  aria-busy={row.page?.refresh || undefined}
                  data-incomplete-body={row.page?.refresh || undefined}
                  className="agent-transcript-row"
                  style={disclosure ? undefined : { top: item.start, height: row.spacerHeight }}
                >
                  {disclosure ? (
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
              return disclosure ? (
                <div key={row.id} className="agent-work-range" data-expanded={entry.expanded || undefined} style={{top: item.start, height: item.rangeEnd - item.start}}>
                  {content}
                </div>
              ) : content;
            })}</OpenWorkDetails>
          </div>
        )}
      </div>
      {snapshot.error && history && canRead ? (
        <div className="agent-history-error">
          <span role="alert">{snapshot.error}</span>
          <Button onClick={() => history.retry()}>Retry loading history</Button>
        </div>
      ) : scroll.loadingHistory && (
        <div className="agent-history-loading agent-muted" role="status">
          {live ? "Loading history…" : "Reconnecting…"}
        </div>
      )}
      {scroll.canJumpToLatest && (
        <div className="agent-jump">
          <Button onClick={() => scroll.navigate()}>
            <ArrowDown size={13} aria-hidden="true" />
            Jump to latest
          </Button>
        </div>
      )}
    </div>
  );
}
