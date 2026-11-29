import type {
  Interaction, InteractionResponse, ProviderStatus, ProviderUpdate, TurnOutcome,
} from "@unimux/agent-protocol";

export interface ProviderConfig {
  cwd: string;
  model?: string;
  nativeSessionId?: string;
}

export interface ProviderTurn {
  signal: AbortSignal;
  saveSessionId(id: string): void;
  update(event: ProviderUpdate): void;
  request(interaction: Interaction, signal?: AbortSignal): Promise<InteractionResponse>;
}

export interface ProviderSession {
  readonly closed: boolean;
  /** Return true only when release cannot abandon native work. Unknown means keep the runtime. */
  canReleaseIdle?(): boolean | Promise<boolean>;
  run(text: string, turn: ProviderTurn): Promise<{ outcome: TurnOutcome; error?: string }>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface Provider {
  id: string;
  name: string;
  probe(): Promise<Omit<ProviderStatus, "id" | "name">>;
  open(config: ProviderConfig): Promise<ProviderSession>;
}
