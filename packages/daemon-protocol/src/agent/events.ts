import type { ChatSettings, ProviderModel } from "./settings.js";
import type { ApprovalRequest } from "./approval.js";
import type { AttachmentInputs } from "./attachments.js";
import type { Attachment } from "./methods.js";
import type { WebCitation } from "./links.js";
import type { ActivityUpdate, ActivityDelta, ActiveTurnView } from "./activity.js";
import type { BackgroundWork } from "./background.js";
import type { ConversationItem } from "./conversation.js";
import type { AppCommand } from "./commands.js";

export type SessionStatus = "idle" | "running" | "waiting" | "closed";
/** Session-wide activity across foreground turns, continuations and outstanding requests. */
export type SessionWorkState = "working" | "waiting" | "idle";
export type TurnOutcome = "completed" | "interrupted" | "failed";
export type TurnErrorCode = "authentication_required" | "rate_limit";
export interface TurnResult {
  outcome: TurnOutcome;
  error?: string;
  errorCode?: TurnErrorCode;
}

export interface QuotaWindow {
  /** Stable within a bucket across quota reads and live updates. */
  id: string;
  label: string;
  shortLabel: string;
  order: number;
  /** A provider-reported model family or named allowance (not a guessed model match). */
  bucket?: { id: string; name: string };
  used: number;
  resetsAt?: string;
}

export type ResetOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
export interface UsageReset {
  id: string;
  label: string;
  description: string;
  count: number;
  /** null means no expiration. Omitted when the provider gives no date. */
  expiresAt?: string | null;
  /** A provider-managed balance may only report the earliest known expiry. */
  earliestOnly?: true;
  blockedReason?: string;
  availableAt?: string;
}
export interface UsageReport {
  windows: QuotaWindow[];
  /** An empty list confirms zero resets. Omitted when discovery is unavailable. */
  resets?: UsageReset[];
  issue?: "auth" | "rateLimited" | "unavailable" | "unsupported";
  retryAt?: number;
  refreshing?: boolean;
}

export interface ProviderCapabilities {
  steer?: true;
  attachments?: AttachmentInputs;
}

export interface TitleModelSettings {
  model: string;
  models: Pick<ProviderModel, "id" | "name" | "description">[];
}

export interface ProviderDetails {
  capabilities?: ProviderCapabilities;
  models: ProviderModel[];
  /** Native configuration, sanitized for display only. */
  permissionSummary?: string;
}

export interface SessionSummary extends ChatSettings {
  title?: string;
  id: string;
  loginId: string;
  cwd: string;
  status: SessionStatus;
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SessionListCursor = Pick<SessionSummary, "createdAt" | "id">;

export interface SessionListEntry extends SessionSummary {
  workState: SessionWorkState;
  unread: boolean;
}

export interface Question {
  id: string;
  prompt: string;
  header?: string;
  options?: { id: string; label: string; description?: string; preview?: string }[];
  multiple?: boolean;
  allowOther?: boolean;
  secret?: boolean;
}

export type ApprovalScope = "session" | "always";
export type FormValue = string | number | boolean | string[];
export interface FormField {
  id: string; label: string; description?: string; type: "string" | "number" | "integer" | "boolean" | "strings";
  required?: boolean; options?: string[]; optionLabels?: Record<string, string>; default?: FormValue; min?: number; max?: number;
  minLength?: number; maxLength?: number; minItems?: number; maxItems?: number; uniqueItems?: boolean;
  format?: "email" | "uri" | "date" | "date-time";
}

export type Interaction =
  | ApprovalRequest
  | { kind: "question"; questions: Question[] }
  | { kind: "form"; title: string; description: string; fields: FormField[]; approvalScopes?: ApprovalScope[] }
  | { kind: "link"; title: string; description: string; url: string };

export type InteractionResponse = { choice: string } | { answers: Record<string, string[]>; attachments?: Attachment[] } | { form: Record<string, FormValue>; scope?: ApprovalScope } | { cancel: true };
export type PendingRequest = Interaction & { id: string; turnId: string | null; responseMode?: "message" };
export type InteractionResolution = { status: "answered" | "cancelled" | "expired"; response?: InteractionResponse; redacted?: true };
export type MessagePhase = "commentary" | "partial" | "final";
export type MessageClassification = { phase?: MessagePhase; delivery?: "async" };

export interface QueuedMessage {
  clientMessageId: string; turnId: string; text: string; attachments?: Attachment[];
  command?: { id: string; args: string }; literal?: true;
}

export type ProviderUpdate =
  | ({ type: "message.delta"; itemId: string; delta: string } & MessageClassification)
  | ({ type: "message.completed"; itemId: string; superseded?: true; citations?: WebCitation[]; text?: string; attachments?: Attachment[] } & MessageClassification)
  | { type: "media.output"; itemId: string; source: { path: string } | { data: string; mimeType: string }; category?: "image" | "media"; name?: string }
  | { type: "question.asked"; itemId: string; questions: (Omit<Question,"secret"> & {secret?:false})[] }
  | ActivityUpdate | ActivityDelta;

/** Provider acceptance is distinct from observing the message in native model context. */
export type SteeringDelivery = { status: "pending" | "accepted" | "applied" | "rejected" | "uncertain"; detail?: string };

export type SessionEventBody =
  | ({ type: "session.status"; status: SessionStatus; turnId: string | null; startedAt?: string; overlapping?: true; completionDeferred?: true } & Partial<TurnResult>)
  | { type: "conversation.item"; item: ConversationItem }
  | { type: "session.title"; title: string }
  | { type: "session.settings"; settings: ChatSettings }
  | { type: "message.user"; turnId: string; text: string; clientMessageId?: string; attachments?: Attachment[]; steering?: SteeringDelivery }
  | { type: "message.delivery"; turnId: string; clientMessageId: string; steering: SteeringDelivery }
  | { type: "background.updated"; turnId: string | null; work: BackgroundWork }
  | { type: "queue.changed"; queued: QueuedMessage[] }
  | ({ type: "message.assistant" } & AssistantMessage)
  | { type: "turn.outputTruncated"; turnId: string; limitChars: number }
  | { type: "turn.settlementPending"; turnId: string }
  | { type: "turn.phase"; turnId: string; phase: ActiveTurnView["phase"]; startedAt: string }
  | ({ turnId: string } & Exclude<ProviderUpdate, { type: "message.completed" | "question.asked" | "media.output" }>)
  | { type: "request.opened"; request: PendingRequest }
  | { type: "request.closed"; requestId: string; resolution?: InteractionResolution };

export type SessionEvent = SessionEventBody & { sessionId: string; sequence: number; at: string; workState?: SessionWorkState };

export interface AssistantMessage extends MessageClassification {
  turnId: string;
  itemId: string;
  text: string;
  startSequence: number;
  startedAt: string;
  citations?: WebCitation[];
  attachments?: Attachment[];
  interrupted?: true;
  /** The provider started a replacement for this unfinished response. */
  superseded?: true;
}

export interface FinishedTurn {
  turnId: string;
  sequence: number;
  outcome: "completed" | "failed";
}

export function finishedTurn(event: SessionEvent): FinishedTurn | undefined {
  const status = event.type === "conversation.item" ? event.item : event;
  if (status.type === "session.status" && !status.completionDeferred && !status.overlapping && status.turnId &&
      (status.outcome === "completed" || status.outcome === "failed")) {
    return { turnId: status.turnId, sequence: event.sequence, outcome: status.outcome };
  }
}

export interface SessionSnapshot {
  workState: SessionWorkState;
  latestFinishedTurn?: FinishedTurn;
  session: SessionSummary;
  sequence: number;
  timeline: ConversationItem[];
  historyBefore: number | null;
  pendingRequests: PendingRequest[];
  activeTurn?: ActiveTurnView;
  queued?: QueuedMessage[];
  outputTruncated?: true;
  settlementPending?: true;
}

export interface ProviderStatus {
  id: string;
  name: string;
  available: boolean;
  detail?: string;
  canSignIn?: boolean;
  commandActions?: AppCommand[];
}

export type ProviderAuthState =
  | { status: "signed_in" | "signed_out" | "unknown" }
  | { status: "signing_in"; browserUrl?: string; openBrowser?: true; acceptsCode?: true }
  | { status: "failed"; message: string };

export type ProviderAuthAction =
  | { action: "status" | "start" | "cancel" }
  | { action: "code"; code: string };

export interface LoginStatus extends ProviderStatus {
  providerId: string;
  providerName: string;
  providerEnabled: boolean;
  enabled: boolean;
  kind: "default" | "managed";
  customName?: string;
  icon?: string;
  account?: string;
  retired?: boolean;
}
