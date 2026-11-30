import type {
  ChatSettings, QuotaWindow, ProviderDetails, Interaction, InteractionResponse, ProviderAuthAction, ProviderAuthState, ProviderCommand, ProviderStatus, ProviderUpdate, TurnResult,
} from "@unimux/agent-protocol";

export interface ProviderConfig {
  cwd: string;
  model?: string;
  nativeSessionId?: string;
  onUsage?(windows: QuotaWindow[]): void;
}

export interface ProviderTurn {
  settings?: ChatSettings;
  signal: AbortSignal;
  literal?: true;
  saveSessionId(id: string): void;
  update(event: ProviderUpdate): void;
  request(interaction: Interaction, signal?: AbortSignal): Promise<InteractionResponse>;
}

export interface ProviderSession {
  readonly closed: boolean;
  /** Return true only when release cannot abandon native work. Unknown means keep the runtime. */
  canReleaseIdle?(): boolean | Promise<boolean>;
  run(text: string, turn: ProviderTurn): Promise<TurnResult>;
  commands?(): Promise<ProviderCommand[] | undefined>;
  runCommand?(id: string, args: string, turn: ProviderTurn): Promise<TurnResult>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface Provider {
  id: string;
  name: string;
  readUsage?(): Promise<QuotaWindow[] | undefined>;
  details?(): Promise<ProviderDetails>;
  probe(): Promise<Omit<ProviderStatus, "id" | "name">>;
  auth?(input: ProviderAuthAction): Promise<ProviderAuthState>;
  commands?(cwd: string): Promise<ProviderCommand[]>;
  shutdown?(): Promise<void>;
  open(config: ProviderConfig): Promise<ProviderSession>;
}
