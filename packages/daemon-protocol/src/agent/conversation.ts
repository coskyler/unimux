import { appendActivityDelta, mergeActivity, type ActivityUpdate } from "./activity.js";
import { isBackgroundActive } from "./background.js";
import type { InteractionResolution, SessionEvent } from "./events.js";

/** One durable record per conversation item. The anchor never changes;
 * revision orders updates independently of history pagination. */
export type ConversationItem = (
  | Extract<SessionEvent, { type: "message.user" | "tool.updated" | "activity.updated" | "session.status" | "turn.outputTruncated" | "background.updated" }>
  | (Extract<SessionEvent, { type: "message.assistant" }> & { streaming?: true; textLength?: number })
  | (Extract<SessionEvent, { type: "request.opened" }> & { resolution?: InteractionResolution })
) & { id: string; revision: number; deferred?: true };

/** Unfinished items must remain subscribed even when their original page is evicted. */
export function isConversationItemActive(item: ConversationItem): boolean {
  switch (item.type) {
    case "background.updated": return isBackgroundActive(item.work);
    case "request.opened": return !item.resolution;
    case "message.assistant": return item.streaming === true;
    case "message.user": return item.steering?.status === "pending" || item.steering?.status === "accepted";
    case "activity.updated": case "tool.updated": return item.status === "running";
    default: return false;
  }
}

/** Extract provider activity facts without the item or transport envelope. */
export function conversationActivity(item: ConversationItem | undefined): ActivityUpdate | undefined {
  if (item?.type !== "tool.updated" && item?.type !== "activity.updated") return;
  const {deferred: _deferred, id: _id, revision: _revision, sequence: _sequence, at: _at, sessionId: _session, turnId: _turn, ...activity} = item;
  return activity;
}

function requestItemId(id: string) { return id.startsWith("async:") ? "assistant:"+id.slice(6) : "request:"+id; }

export function conversationItemId(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "conversation.item": return event.item.id;
    case "message.user": case "message.delivery": return `user:${event.clientMessageId ?? event.turnId}`;
    case "message.delta": case "message.assistant": return `assistant:${event.turnId}:${event.itemId}`;
    case "tool.updated": case "activity.updated": case "activity.delta": return `activity:${event.turnId}:${event.itemId}`;
    case "session.status": return event.outcome && event.turnId ? `outcome:${event.turnId}` : undefined;
    case "background.updated": return `background:${event.work.id}`;
    case "turn.outputTruncated": return `truncated:${event.turnId}`;
    case "request.opened": return requestItemId(event.request.id);
    case "request.closed": return requestItemId(event.requestId);
  }
}

export function applyConversationEvent(previous: ConversationItem | undefined, event: SessionEvent): ConversationItem | undefined {
  const id = conversationItemId(event);
  if (!id || (previous && previous.revision >= event.sequence)) return previous;
  const revision = event.sequence;
  const stamp = { id, revision, sequence: previous?.sequence ?? event.sequence, at: previous?.at ?? event.at };
  switch (event.type) {
    case "conversation.item": return event.item;
    case "background.updated":
      return { ...event, turnId: previous?.type === "background.updated" ? previous.turnId ?? event.turnId : event.turnId, ...stamp };
    case "message.user": case "turn.outputTruncated": case "session.status":
      return { ...event, ...stamp };
    case "request.opened":
      return previous?.type === "request.opened" ? previous : { ...event, ...stamp };
    case "message.delivery":
      return previous?.type === "message.user" && previous.turnId === event.turnId ? { ...previous, steering: event.steering, revision } : previous;
    case "message.delta": {
      // A resumed item disproves the earlier replacement, even if the turn ends before completion.
      if (previous && (previous.type !== "message.assistant" || !(previous.streaming || previous.superseded))) return previous;
      const { sessionId, turnId, itemId } = event;
      return { type: "message.assistant", sessionId, turnId, itemId, ...stamp,
        startSequence: stamp.sequence, startedAt: stamp.at, text: (previous?.text ?? "") + event.delta, streaming: true,
        phase: event.phase ?? previous?.phase, delivery: event.delivery ?? previous?.delivery };
    }
    case "message.assistant":
      return { ...event, ...stamp, sequence: previous?.sequence ?? event.startSequence ?? stamp.sequence, at: previous?.at ?? event.startedAt ?? stamp.at,
        phase: event.phase ?? (previous?.type === "message.assistant" ? previous.phase : undefined),
        delivery: event.delivery ?? (previous?.type === "message.assistant" ? previous.delivery : undefined) };
    case "tool.updated": case "activity.updated": {
      const prior = conversationActivity(previous);
      return { ...mergeActivity(prior, event), sessionId: event.sessionId, turnId: event.turnId, ...stamp, sequence: previous?.sequence ?? event.startSequence ?? stamp.sequence };
    }
    case "activity.delta":
      return previous && (previous.type === "tool.updated" || previous.type === "activity.updated") && previous.status === "running"
        ? { ...appendActivityDelta(previous, event), sessionId: previous.sessionId, turnId: previous.turnId, id: previous.id, sequence: previous.sequence, at: previous.at, revision } : previous;
    case "request.closed":
      return previous?.type === "request.opened" ? { ...previous, revision, resolution: event.resolution ?? { status: "cancelled" } } : previous;
    default: return previous;
  }
}

export function mergeConversationItems(items: readonly ConversationItem[], updates: readonly ConversationItem[]): ConversationItem[] {
  const map = new Map(items.map(item => [item.id, item]));
  for (const item of updates) if ((map.get(item.id)?.revision ?? -1) < item.revision) map.set(item.id, item);
  return [...map.values()].sort((a, b) => a.sequence - b.sequence);
}

export function projectConversation(events: readonly SessionEvent[]): ConversationItem[] {
  const items = new Map<string, ConversationItem>();
  for (const event of events) {
    const id = conversationItemId(event);
    if (!id) continue;
    const item = applyConversationEvent(items.get(id), event);
    if (item) items.set(id, item);
  }
  return [...items.values()].sort((a,b) => a.sequence-b.sequence);
}
