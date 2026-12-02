import { applyConversationEvent, conversationItemId, mergeConversationItems, type ConversationItem, type ActiveTurnView, type QueuedMessage, type PendingRequest, type SessionEvent, type SessionSnapshot, type SessionSummary } from "@unimux/agent-protocol";

export type HistoryPage = Pick<SessionSnapshot, "timeline" | "historyBefore">;

type FinishedTurn = { turnId: string; sequence: number; outcome: "completed" | "failed" };

function finishedTurn(event: SessionEvent): FinishedTurn | undefined {
  if (event.type === "session.status" && event.turnId && (event.outcome === "completed" || event.outcome === "failed")) {
    return { turnId: event.turnId, sequence: event.sequence, outcome: event.outcome };
  }
}

export interface SessionState {
  session: SessionSummary;
  sequence: number;
  items: readonly ConversationItem[];
  historyBefore: number | null;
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
  const finished = snapshot.timeline.findLast(event => finishedTurn(event));
  return {
    latestFinishedTurn: finished && finishedTurn(finished),
    session:snapshot.session, sequence:snapshot.sequence, ...projection(snapshot.timeline),
    historyBefore:snapshot.historyBefore, queued:snapshot.queued ?? [], settlementPending:snapshot.settlementPending === true,
    activeTurn:snapshot.activeTurn,
  };
}
export function withHistory(state: SessionState,page: HistoryPage): SessionState {
  return {...state,...projection(mergeConversationItems(state.items,page.timeline)),historyBefore:page.historyBefore};
}
export function withEvent(state: SessionState,event: SessionEvent): SessionState {
  const next = {...state,sequence:event.sequence};
  const id = conversationItemId(event);
  if (id) {
    const previous = state.items.find(item=>item.id === id);
    const item = applyConversationEvent(previous,event);
    if (item && item !== previous) Object.assign(next,projection(mergeConversationItems(state.items,[item])));
  }
  if (event.type === "session.status") {
    const finished = finishedTurn(event);
    if (finished) next.latestFinishedTurn = finished;
    const turnId = event.status === "running" || event.status === "waiting" ? event.turnId : null;
    next.session = { ...state.session, status: event.status, turnId, updatedAt: event.at };
    if (turnId !== state.session.turnId) {
      next.settlementPending = false;
      next.activeTurn = turnId ? { id: turnId, startedAt: event.startedAt ?? event.at, phase: "starting" } : undefined;
    }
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
