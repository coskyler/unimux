import type { PendingRequest, SessionEvent, SessionSnapshot, SessionSummary, ToolUpdate, TurnErrorCode } from "@unimux/agent-protocol";

export type HistoryPage = Pick<SessionSnapshot, "timeline" | "historyBefore">;

export interface TranscriptRow {
  id: string;
  kind: "user" | "assistant" | "tool" | "failure" | "notice";
  sequence: number;
  updated: number;
  text: string;
  turnId?: string;
  errorCode?: TurnErrorCode;
  detail?: string;
  streaming?: boolean;
  tool?: Pick<ToolUpdate, "name" | "status"> & { turnId: string };
}

export interface SessionState {
  session: SessionSummary;
  sequence: number;
  rows: readonly TranscriptRow[];
  partials: ReadonlyMap<string, string>;
  historyBefore: number | null;
  pending: readonly PendingRequest[];
  settlementPending: boolean;
}

function upsert(rows: readonly TranscriptRow[], row: TranscriptRow): readonly TranscriptRow[] {
  const index = rows.findIndex(({ id }) => id === row.id);
  if (index === -1) {
    const added = [...rows, row];
    return row.sequence >= (rows.at(-1)?.sequence ?? 0) ? added : added.sort((a, b) => a.sequence - b.sequence);
  }
  const earlier = rows[index]!;
  const latest = earlier.updated > row.updated ? earlier : row;
  const sequence = Math.min(earlier.sequence, row.sequence);
  const replaced = rows.with(index, { ...latest, sequence, detail: latest.detail ?? earlier.detail ?? row.detail });
  return sequence === earlier.sequence ? replaced : replaced.sort((a, b) => a.sequence - b.sequence);
}

function transcript(rows: readonly TranscriptRow[], event: SessionEvent): readonly TranscriptRow[] {
  const { sequence, type } = event;
  const base = { sequence, updated: sequence };
  switch (type) {
    case "message.user":
      return upsert(rows, { ...base, id: `user:${event.turnId}`, kind: "user", text: event.text, turnId: event.turnId });
    case "message.assistant":
      return upsert(rows, {
        ...base, id: `assistant:${event.turnId}:${event.itemId}`,
        kind: "assistant", turnId: event.turnId, sequence: event.startSequence, text: event.text,
      });
    case "tool.updated":
      return upsert(rows, {
        ...base, id: `tool:${event.turnId}:${event.itemId}`, kind: "tool",
        text: event.name, detail: event.detail, turnId: event.turnId,
        tool: { name: event.name, status: event.status, turnId: event.turnId },
      });
    case "session.status":
      if (event.outcome === "failed" && event.turnId) {
        return upsert(rows, {
          ...base, id: `outcome:${event.turnId}`, kind: "failure", turnId: event.turnId,
          text: event.error ?? "", errorCode: event.errorCode,
        });
      }
      if (event.outcome === "interrupted") {
        return upsert(rows, {
          ...base, id: `outcome:${event.turnId}`, kind: "notice", text: "Turn stopped", detail: event.error,
        });
      }
      return rows;
    case "turn.outputTruncated":
      return upsert(rows, {
        ...base, id: `truncated:${event.turnId}`, kind: "notice",
        text: "The daemon reached its output limit for this turn.",
      });
    default:
      return rows;
  }
}

export function fromSnapshot(snapshot: SessionSnapshot): SessionState {
  let rows = snapshot.timeline.reduce<readonly TranscriptRow[]>(transcript, []);
  const partials = new Map<string, string>();
  for (const message of snapshot.partialMessages) {
    const id = `assistant:${message.turnId}:${message.itemId}`;
    partials.set(id, message.text);
    rows = upsert(rows, {
      id, kind: "assistant", turnId: message.turnId,
      sequence: message.startSequence, updated: snapshot.sequence, text: "", streaming: true,
    });
  }
  if (snapshot.outputTruncated && snapshot.session.turnId) {
    const id = `truncated:${snapshot.session.turnId}`;
    if (!rows.some((row) => row.id === id)) {
      rows = upsert(rows, {
        id, kind: "notice", sequence: snapshot.sequence, updated: snapshot.sequence,
        text: "The daemon reached its output limit for this turn.",
      });
    }
  }
  return {
    session: snapshot.session, sequence: snapshot.sequence, rows, partials, historyBefore: snapshot.historyBefore,
    pending: snapshot.pendingRequests, settlementPending: snapshot.settlementPending === true,
  };
}

export function withHistory(state: SessionState, page: HistoryPage): SessionState {
  return { ...state, rows: page.timeline.reduce(transcript, state.rows), historyBefore: page.historyBefore };
}

export function withEvent(state: SessionState, event: SessionEvent): SessionState {
  const next = { ...state, sequence: event.sequence, rows: transcript(state.rows, event) };
  if (event.type === "message.delta" || event.type === "message.assistant") {
    const id = `assistant:${event.turnId}:${event.itemId}`;
    const partials = new Map(state.partials);
    if (event.type === "message.delta") {
      if (!partials.has(id)) next.rows = upsert(state.rows, { id, kind: "assistant", text: "", turnId: event.turnId,
        sequence: event.sequence, updated: event.sequence, streaming: true });
      partials.set(id, (partials.get(id) ?? "") + event.delta);
    } else partials.delete(id);
    next.partials = partials;
  } else if (event.type === "session.status") {
    const turnId = event.status === "running" || event.status === "waiting" ? event.turnId : null;
    next.session = { ...state.session, status: event.status, turnId, updatedAt: event.at };
    if (turnId !== state.session.turnId) {
      next.pending = [];
      next.settlementPending = false;
    }
  } else if (event.type === "session.settings") {
    next.session = { ...state.session, ...event.settings, updatedAt: event.at };
  } else if (event.type === "request.opened") {
    next.pending = [...state.pending, event.request];
  } else if (event.type === "request.closed") {
    next.pending = state.pending.filter((request) => request.id !== event.requestId);
  } else if (event.type === "turn.settlementPending") {
    next.settlementPending = true;
  }
  return next;
}
