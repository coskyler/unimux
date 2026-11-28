export type SessionStatus = "idle" | "running" | "waiting" | "closed";
export type TurnOutcome = "completed" | "interrupted" | "failed";

export interface SessionSummary {
  id: string;
  provider: string;
  cwd: string;
  model?: string;
  status: SessionStatus;
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SessionListCursor = Pick<SessionSummary, "createdAt" | "id">;

export interface Question {
  id: string;
  prompt: string;
  header?: string;
  options?: { id: string; label: string; description?: string }[];
  multiple?: boolean;
  allowOther?: boolean;
  secret?: boolean;
}

export type Interaction =
  | { kind: "approval"; title: string; detail?: string; itemId?: string; choices: { id: string; label: string }[] }
  | { kind: "question"; questions: Question[] };

export type InteractionResponse = { choice: string } | { answers: Record<string, string[]> } | { cancel: true };
export type PendingRequest = Interaction & { id: string; turnId: string };

export interface ToolUpdate {
  type: "tool.updated";
  itemId: string;
  name: string;
  status: "running" | "completed" | "failed" | "interrupted";
  detail?: string;
}

export type ProviderUpdate =
  | { type: "message.delta"; itemId: string; delta: string }
  | { type: "message.completed"; itemId: string }
  | ToolUpdate;

export type SessionEventBody =
  | { type: "session.status"; status: SessionStatus; turnId: string | null; outcome?: TurnOutcome; error?: string }
  | { type: "message.user"; turnId: string; text: string }
  | ({ type: "message.assistant" } & AssistantMessage)
  | { type: "turn.outputTruncated"; turnId: string; limitChars: number }
  | { type: "turn.settlementPending"; turnId: string }
  | ({ turnId: string } & Exclude<ProviderUpdate, { type: "message.completed" }>)
  | { type: "request.opened"; request: PendingRequest }
  | { type: "request.closed"; requestId: string };

export type SessionEvent = SessionEventBody & { sessionId: string; sequence: number; at: string };

export interface AssistantMessage {
  turnId: string;
  itemId: string;
  text: string;
  startSequence: number;
  startedAt: string;
}

export interface SessionSnapshot {
  session: SessionSummary;
  sequence: number;
  timeline: SessionEvent[];
  historyBefore: number | null;
  partialMessages: AssistantMessage[];
  pendingRequests: PendingRequest[];
  outputTruncated?: true;
  settlementPending?: true;
}

export interface ProviderStatus {
  id: string;
  name: string;
  available: boolean;
  detail?: string;
}
