import { isConversationItemActive, applyConversationEvent, conversationItemId, mergeConversationItems, type ConversationItem, type FinishedTurn, type ActiveTurnView, type QueuedMessage, type PendingRequest, type SessionEvent, type SessionSnapshot, type SessionSummary } from "@unimux/daemon-protocol";

export type HistoryPage = Pick<SessionSnapshot, "timeline" | "historyBefore">;

// Keep the live subscription small even when a window stays open for days. Each
// transcript owns its historical pages; unfinished operations survive rollover.
const LIVE_PAGE = 100;

function finishedTurn(event: SessionEvent): FinishedTurn | undefined {
  const status = event.type === "conversation.item" ? event.item : event;
  if (status.type === "session.status" && !status.completionDeferred && !status.overlapping && status.turnId &&
      (status.outcome === "completed" || status.outcome === "failed")) {
    return { turnId: status.turnId, sequence: event.sequence, outcome: status.outcome };
  }
}

export interface SessionState {
  workState: SessionSnapshot["workState"];
  session: SessionSummary;
  sequence: number;
  items: readonly ConversationItem[];
  historyBefore: number | null;
  snapshotSequence: number;
  lastChange?: ConversationItem;
  lastPrompt?: Extract<ConversationItem, {type:"message.user"}>;
  lastPromptUsedTool: boolean;
  pending: readonly PendingRequest[];
  queued: readonly QueuedMessage[];
  settlementPending: boolean;
  activeTurn?: ActiveTurnView;
  latestFinishedTurn?: FinishedTurn;
}

function projection(items: readonly ConversationItem[]) {
  return { items, pending: items.flatMap(item => item.type === "request.opened" && !item.resolution ? [item.request] : []) };
}
export function fromSnapshot(snapshot: SessionSnapshot): SessionState {
  const lastPrompt = snapshot.timeline.findLast(item=>item.type==="message.user");
  return {
    workState: snapshot.workState,
    latestFinishedTurn: snapshot.latestFinishedTurn,
    session:snapshot.session, sequence:snapshot.sequence, ...projection(snapshot.timeline),
    snapshotSequence:snapshot.sequence, lastPrompt,
    lastPromptUsedTool: snapshot.timeline.some(item=>item.type==="tool.updated" && item.turnId===lastPrompt?.turnId),
    historyBefore:snapshot.historyBefore, queued:snapshot.queued ?? [], settlementPending:snapshot.settlementPending === true,
    activeTurn:snapshot.activeTurn,
  };
}
export function withEvent(state: SessionState,event: SessionEvent): SessionState {
  const next = {...state,sequence:event.sequence,workState:event.workState ?? state.workState};
  const id = conversationItemId(event);
  if (id) {
    const previous = state.items.find(item=>item.id === id);
    const item = applyConversationEvent(previous,event);
    if (item && item !== previous) {
      let items = mergeConversationItems(state.items, [item]);
      const recent = items.filter(row => row.sequence >= (state.historyBefore ?? 0));
      if (recent.length >= LIVE_PAGE * 2) next.historyBefore = recent.at(-LIVE_PAGE)!.sequence;
      if (next.historyBefore !== null) items = items.filter(row => row.sequence >= next.historyBefore! || isConversationItemActive(row));
      next.lastChange = item;
      Object.assign(next, projection(items));
      if (item.type === "message.user" && item.sequence >= (state.lastPrompt?.sequence ?? 0)) {
        next.lastPrompt = item;
        if (item.id !== state.lastPrompt?.id) next.lastPromptUsedTool = false;
      }
      if (item.type === "tool.updated" && item.turnId === next.lastPrompt?.turnId) next.lastPromptUsedTool = true;
    }
  }
  const finished = finishedTurn(event);
  if (finished) next.latestFinishedTurn = finished;
  if (event.type === "session.status" && !event.overlapping) {
    const turnId = event.status === "running" || event.status === "waiting" ? event.turnId : null;
    next.session = { ...state.session, status: event.status, turnId, updatedAt: event.at };
    if (turnId !== state.session.turnId) {
      next.settlementPending = false;
      next.activeTurn = turnId ? { id: turnId, startedAt: event.startedAt ?? event.at, phase: "starting" } : undefined;
    }
  } else if (event.type === "session.title") {
    next.session = { ...state.session, title: event.title };
  } else if (event.type === "session.settings") {
    next.session = { ...state.session, ...event.settings, updatedAt: event.at };
  } else if (event.type === "queue.changed") {
    next.queued = event.queued;
  } else if (event.type === "turn.phase" && event.turnId === state.session.turnId) {
    next.activeTurn = { id: event.turnId, startedAt: event.startedAt, phase: event.phase };
  } else if (event.type === "turn.settlementPending") {
    next.settlementPending = true;
  }
  return next;
}
