import type { CliOverrides } from "../../../cli/catalog.js";
import type {
  AppCommand, Attachment, AttachmentInputs, BackgroundWork, ChatSettings, ContextWindow, ConnectionGroup, ConnectionAction, QuotaWindow, UsageReset, ResetOutcome, ProviderDetails, Interaction, InteractionResponse, ProviderAuthAction, ProviderAuthState, ProviderCommand, ProviderStatus, ProviderUpdate, ToolUpdate, TurnResult, ProviderCapabilities, SteeringDelivery,
} from "@unimux/daemon-protocol";

export type ResetOffer = Omit<UsageReset, "id" | "blockedReason" | "availableAt"> & {
  /** Interchangeable grants within this provider. The first eligible target wins. */
  groupKey: string;
} & (
  | { blockedReason?: never; availableAt?: never; redeem(requestId: string): Promise<ResetOutcome> }
  | { blockedReason: string; availableAt?: string; redeem?: never }
);
export type UsageObservation =
  | { type: "update"; windows: QuotaWindow[] }
  | { type: "refresh" };

export type UsageRead = QuotaWindow[] | {windows: QuotaWindow[]; offers: ResetOffer[]} | undefined;

export interface ResolvedAttachment extends Attachment { path: string }
export interface PromptInput {
  literal?: true;
  attachments?: readonly ResolvedAttachment[];
  attachmentInputs?: AttachmentInputs;
}
export interface SteeringInput extends PromptInput {
  turnId: string;
  clientMessageId: string;
  report(delivery: SteeringDelivery): void;
}

/** A definitive rejection before handing input to the provider. Other errors leave delivery uncertain. */
export class SteeringRejected extends Error {}

export interface ProviderConfig {
  shellEnv?: Record<string, string>;
  cwd: string;
  instructions?: string;
  model?: string;
  nativeSessionId?: string;
  /** A parent turn started by the runtime, independent of a submitted prompt. */
  openTurn?(run: (context: ProviderTurn) => Promise<TurnResult>): boolean;
  backgroundReported?(id: string): void;
  onBackgroundWork?(work: BackgroundWork): void;
  onUsage?(observation: UsageObservation): void;
  onContext?(context: ContextWindow): void;
  onTelemetryChanged?(field: "context" | "metadata"): void;
  request?(interaction: Interaction, signal?: AbortSignal): Promise<InteractionResponse>;
}

// Transport the bytes to the attachment store without putting them on the event stream.
export type ToolFile = { data: string; mimeType: string };
export type ToolResult = { type: "tool.result"; tool: ToolUpdate; files: ToolFile[] };

export function toolResult(tool: ToolUpdate, files: ToolFile[]): ToolResult | ToolUpdate {
  return files.length ? { type: "tool.result", tool, files } : tool;
}

export interface ProviderTurn extends PromptInput {
  turnId?: string;
  settings?: ChatSettings;
  signal: AbortSignal;
  saveSessionId(id: string): void;
  update(event: ProviderUpdate | ToolResult): void;
  request(interaction: Interaction, signal?: AbortSignal): Promise<InteractionResponse>;
}

export interface ConnectionSource {
  read(refresh: boolean): Promise<ConnectionGroup[]>;
  act(id: string, action: ConnectionAction, valid: () => boolean): Promise<{ authorizationUrl?: string }>;
  subscribe?(listener: () => void): () => void;
  readonly authenticating?: boolean;
}
export interface ConnectionLease {
  source: ConnectionSource;
  valid(): boolean;
  release(): Promise<void>;
}
export interface ProviderSession {
  readonly closed: boolean;
  /** Return true only when release cannot abandon native work. Unknown means keep the runtime. */
  canReleaseIdle?(): boolean | Promise<boolean>;
  run(text: string, turn: ProviderTurn): Promise<TurnResult>;
  steer?(text: string, input: SteeringInput): Promise<void>;
  commands?(): Promise<ProviderCommand[] | undefined>;
  runCommand?(id: string, args: string, turn: ProviderTurn): Promise<TurnResult>;
  readContext?(): Promise<ContextWindow | undefined>;
  connections?(): Promise<ConnectionSource>;
  appliedSettings?(): ChatSettings | undefined;
  permissionSummary?(): string | undefined;
  stopBackgroundWork?(workId: string): Promise<void>;
  configureLive?(settings: ChatSettings): Promise<void>;
  interrupt(turnId: string): Promise<void>;
  close(): Promise<void>;
}

/** Exact adapter-owned native identities, not global name-based overrides. */
export interface ProviderCommandAction extends AppCommand {
  replaces?: readonly string[];
}

export interface TitleRequest {
  instructions: string;
  input: string;
  cwd: string;
  model: string;
  signal: AbortSignal;
}

export interface Provider {
  signOut?(): Promise<void>;
  cliOverrides?: CliOverrides;
  instructions?: string;
  titles?: { defaultModel: string; generate(request: TitleRequest): Promise<string | undefined> };
  id: string;
  name: string;
  capabilities?: ProviderCapabilities;
  readUsage?(): Promise<UsageRead>;
  details?(cwd?: string): Promise<ProviderDetails>;
  probe(): Promise<Omit<ProviderStatus, "id" | "name">>;
  auth?(input: ProviderAuthAction): Promise<ProviderAuthState>;
  commandActions?: readonly ProviderCommandAction[];
  accountCommands?: readonly string[];
  commands?(cwd: string): Promise<ProviderCommand[]>;
  shutdown?(): Promise<void>;
  inspectDraft?(cwd: string): Promise<ConnectionLease>;
  open(config: ProviderConfig): Promise<ProviderSession>;
}

export interface LoginContext {
  readonly loginId: string;
  /** Absent for the existing native CLI installation. */
  readonly directory?: string;
  verify(account: string | undefined, organization?: string): void;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  createLogin(context: LoginContext): Provider;
}
