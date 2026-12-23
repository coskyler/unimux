import { loginEnvironment } from "../environment.js";
import { claudeTitle } from "./title.js";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { mcpInteraction, mcpResponse } from "../elicitation.js";
import { claudeTool, claudeToolResult } from "./activity.js";
import { readFile } from "node:fs/promises";
import { contextWindow, type ContextWindow, IMAGE_ATTACHMENT_MIME_TYPES } from "@unimux/daemon-protocol";
import { attachmentPrompt } from "../attachment-prompt.js";
import { commandAction } from "../commands.js";
import { SteeringRejected, type PromptInput, type SteeringInput } from "../types.js";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter, on } from "node:events";
import { promisify } from "node:util";
import type {
  CanUseTool, Options, PermissionMode, Query, ResolvedSettings, SDKMessage, SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalChoice, ApprovalDetail, ChatSettings, ProviderDetails, ProviderCommand, Question, TurnResult, WebCitation, ToolUpdate } from "@unimux/daemon-protocol";
import { errorMessage } from "../../../../errors.js";
import type { LoginContext, ProviderDefinition, Provider, ProviderConfig, ProviderSession, ProviderTurn } from "../types.js";
import { claudeQuotaWindows, claudeUsageEvent, readClaudeUsage } from "./usage.js";
import { claudeAuth } from "./auth.js";
import { claudeExecutable } from "./executable.js";
import { claudeFlagChanges, DISCOVERY_TIMEOUT_MS, readApplied, readClaudeSettings, type ClaudeFlags, type ClaudeSettingsQuery } from "./settings.js";
import { claudeCatalog, enrichClaudeCatalog } from "./catalog.js";
import { claudeAutoAllowed, claudeFullAccessAvailable, claudePermissionMode } from "./permissions.js";
import { ClaudeConnections } from "./connections.js";
import { ClaudeBackgroundWork } from "./background.js";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

const claudeInstructions = readFileSync(new URL(import.meta.resolve("#provider-instructions/claude")), "utf8").trim();
const execFileAsync = promisify(execFile);
const APPROVALS: ApprovalChoice[] = [
  { id: "allow", label: "Approve once", effect: "allow", scope: "once" },
  { id: "deny", label: "Deny", effect: "deny" },
];
const CORRELATION_GRACE_MS = 5000;
const usageControl = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET" satisfies keyof Query;

type ClaudeQuery = ClaudeSettingsQuery & Pick<Query, typeof Symbol.asyncIterator | "interrupt" | "close"> & {
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  supportedCommands?: Query["supportedCommands"];
  [usageControl]?(options: { skipBehaviors: true }): Promise<unknown>;
} & Partial<Pick<Query, "accountInfo" | "applyFlagSettings" | "setPermissionMode" | "supportedModels" | "getContextUsage" | "mcpServerStatus" | "reconnectMcpServer" | "stopTask">>;
type QueryFactory = (options: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

interface ActiveTurn {
  context: ProviderTurn;
  done: PromiseWithResolvers<TurnResult>;
  prompt?: SDKUserMessage & { uuid: string };
  text: string;
  steers: Map<string, SteeringInput["report"]>;
  heldSuccess?: true;
  startedSteers: Set<string>;
  submitted: boolean;
  acknowledged?: boolean;
  correlationTimer?: NodeJS.Timeout;
  message?: NativeMessage;
  tools: Map<string, ToolUpdate>;
  compactionId?: string;
  hasAnswer: boolean;
  diagnostic?: { code: string; text: string };
}

interface NativeMessage {
  id: string;
  blockIndex?: number;
  nextIndex: number;
  stopReason?: string;
  stopped?: boolean;
  texts: Map<number, NativeText>;
  reasoning: Map<number, { itemId: string; completed: boolean }>;
}

interface NativeText {
  itemId: string;
  emittedLength: number;
  text?: string;
  citations?: WebCitation[];
}

function textBlock(native: NativeMessage, index: number): NativeText {
  let block = native.texts.get(index);
  if (!block) {
    block = { itemId: `${native.id}:text:${index}`, emittedLength: 0 };
    native.texts.set(index, block);
  }
  return block;
}

const ATTACHMENT_INPUTS = { nativeMimeTypes: [...IMAGE_ATTACHMENT_MIME_TYPES, "application/pdf"], fileReferences: true } as const;

export const claudeDefinition: ProviderDefinition = {
  id: "claude", name: "Claude Code",
  createLogin: context => claudeProvider({ context }),
};

export function claudeProvider(options: {
  context?: LoginContext;
  executable?: string;
  loadQuery?: () => Promise<QueryFactory>;
  resolveSettings?: (cwd: string) => Promise<ResolvedSettings | undefined>;
} = {}): Provider {
  const context = options.context;
  const env = loginEnvironment(context, { CLAUDE_CONFIG_DIR: context?.directory });
  const loadQuery = options.loadQuery ?? (async () => (await import("@anthropic-ai/claude-agent-sdk")).query);
  const executable = () => claudeExecutable(options.executable);
  const sdkOptions = (extraEnv?: NodeJS.ProcessEnv) => ({
    pathToClaudeCodeExecutable: executable(), env: { ...env, ...extraEnv },
  });
  const auth = claudeAuth(executable, undefined, env, context);
  const load = async (): Promise<QueryFactory> => {
    const query = await loadQuery();
    return ({ prompt, options }) => query({ prompt, options: { ...options, ...sdkOptions(options.env) } });
  };
  async function discover<T>(cwd: string, read: (query: ClaudeQuery, signal: AbortSignal, keepPartial: (value: T) => void) => Promise<T>): Promise<T> {
    const launch = await load();
    const controller = new AbortController();
    let partial: T | undefined;
    const deadline = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      if (partial === undefined) deadline.reject(new Error("Claude discovery timed out."));
      else deadline.resolve(partial);
    }, DISCOVERY_TIMEOUT_MS);
    let query: ClaudeQuery | undefined;
    try {
      query = launch({ prompt: emptyInput(controller.signal), options: {
        cwd, persistSession: false, tools: [], strictMcpConfig: true, settings: { disableAllHooks: true },
        abortController: controller,
      } });
      return await Promise.race([read(query, controller.signal, value => { partial = value; }), deadline.promise]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      query?.close();
    }
  }
  async function verifyRuntime(query: ClaudeQuery) {
    const info = await query.accountInfo?.();
    if (context?.directory && (!info?.email || (info.apiProvider && info.apiProvider !== "firstParty"))) {
      throw new Error("Could not verify this Claude login.");
    }
    await auth.verify({email: info?.email});
  }
  let version: string | undefined;
  async function readVersion() {
    const { stdout } = await execFileAsync(executable(), ["--version"], { env, timeout: 5000, windowsHide: true });
    version = stdout.match(/\d+\.\d+\.\d+/)?.[0];
    return stdout.trim();
  }
  async function cliVersion() {
    if (!version) await readVersion().catch(() => undefined);
    return version;
  }
  const readSettings = (cwd: string) => options.loadQuery && !options.resolveSettings ? Promise.resolve(undefined) :
    readClaudeSettings(cwd, context?.directory ? env : undefined, options.resolveSettings);
  return {
    id: "claude",
    name: "Claude Code",
    cliOverrides: { "tasks wait": true, "tasks unwait": true },
    instructions: claudeInstructions,
    accountCommands: ["native:logout", "native:usage", "native:usage-credits", "native:extra-usage"],
    commandActions: [commandAction("freshChat", "native:clear"), commandAction("login", "native:login"),
      commandAction("model"), commandAction("connections")],
    capabilities: { steer: true, attachments: ATTACHMENT_INPUTS },
    ...auth,
    ...(context && { titles: { defaultModel:"haiku", async generate(request) {
      await auth.verify();
      return claudeTitle(request, sdkOptions());
    } } }),
    readUsage() {
      return readClaudeUsage({ env, version: cliVersion, verify: context && auth.verify,
        native: () => discover(homedir(), async query => {
          if (!query[usageControl]) return;
          if (context) await verifyRuntime(query);
          try { return await query[usageControl]({ skipBehaviors: true }); }
          catch { return; } // Older CLIs can reject the SDK control.
        }),
      });
    },
    details(cwd = homedir()): Promise<ProviderDetails> {
      return discover(cwd, async (query, signal, keepPartial) => {
        const settings = readSettings(cwd);
        const models = await query.supportedModels?.() ?? [];
        const fallback = claudeCatalog(models, undefined);
        keepPartial(fallback);
        const [resolved, account] = await Promise.all([
          settings,
          models.some(model => model.supportsFastMode === true) ? query.accountInfo?.().catch(() => undefined) : undefined,
        ]);
        if (signal.aborted) return fallback;
        const details = resolved ? claudeCatalog(models, resolved, account?.apiProvider) : fallback;
        keepPartial(details);
        await enrichClaudeCatalog(details, query, signal);
        return details;
      });
    },
    async commands(cwd) {
      return discoverClaudeCommands(await load(), cwd);
    },
    async probe() {
      try {
        return { available: true, detail: await readVersion() };
      } catch (error) {
        return { available: false, detail: errorMessage(error) };
      }
    },
    async inspectDraft(cwd) {
      const launch = await load();
      const ended = Promise.withResolvers<void>();
      async function* input(): AsyncGenerator<SDKUserMessage> { await ended.promise; }
      const query = launch({ prompt: input(), options: { cwd, persistSession: false, tools: [],
        settings: { disableAllHooks: true } } });
      const source = new ClaudeConnections(query);
      let closed = false;
      const done = (async () => { for await (const _ of query) {} })().catch(() => {}).finally(() => { closed = true; source.dispose(); });
      try { if (context) await verifyRuntime(query); }
      catch (error) { ended.resolve(); query.close(); throw error; }
      return { source, valid: () => !closed, async release() {
        ended.resolve();
        const timer = setTimeout(() => query.close(), 3000);
        try { await done; } finally { clearTimeout(timer); query.close(); }
      } };
    },
    async open(config) {
      return new ClaudeSession(config, await load(), () => readSettings(config.cwd), context && verifyRuntime);
    },
  };
}

class ClaudeSession implements ProviderSession {
  private readonly prompts = new EventEmitter();
  private readonly lifetime = new AbortController();
  private readonly runtimeSafety = new ClaudeRuntimeSafety();
  private readonly background: ClaudeBackgroundWork;
  private active?: ActiveTurn;
  private owner?: ActiveTurn;
  private wake?: ActiveTurn;
  private readonly notifications = new Set<string>();
  private mainTurn?: PromiseWithResolvers<void>;
  private receivedRuntimeActivity = false;
  private query?: ClaudeQuery;
  private sent: ChatSettings = {};
  private uncertainFlags?: ClaudeFlags;
  private observed?: ChatSettings;
  private settingsRevision = 0;
  // Permissions and model flags are independent native writes. A lost
  // permission reply (null) requires reapplying even the previous selection.
  private sentMode?: PermissionMode | null;
  private permissionMode?: string;
  private fullAccessAvailable = false;
  private pump?: Promise<void>;
  private hasConversation: boolean;
  private nativeSessionId?: string;

  constructor(
    private readonly config: ProviderConfig,
    private readonly launch: QueryFactory,
    private readonly readSettings: () => Promise<ResolvedSettings | undefined>,
    private readonly verify?: (query: ClaudeQuery) => Promise<void>,
  ) {
    this.hasConversation = !!config.nativeSessionId;
    this.nativeSessionId = config.nativeSessionId;
    this.background = new ClaudeBackgroundWork(config.onBackgroundWork, () => this.query?.stopTask?.bind(this.query));
  }

  get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  canReleaseIdle(): boolean {
    return !this.inventory?.authenticating && !this.active && !this.mainTurn && (!this.query || !this.receivedRuntimeActivity || this.runtimeSafety.canRelease());
  }

  stopBackgroundWork(id: string) { return this.background.stop(id); }

  commands() {
    return this.query ? claudeCommands(this.query, this.lifetime.signal) : Promise.resolve(undefined);
  }

  async runCommand(id: string, args: string, context: ProviderTurn): Promise<TurnResult> {
    let available: ProviderCommand[];
    try {
      available = this.query ? await claudeCommands(this.query, context.signal) :
        await discoverClaudeCommands(this.launch, this.config.cwd, context.signal);
    } catch {
      if (context.signal.aborted) return { outcome: "interrupted" };
      return { outcome: "failed", error: "Claude could not load the command list." };
    }
    if (context.signal.aborted) return { outcome: "interrupted" };
    const command = available.find((entry) => entry.id === id);
    if (!command || (command.requiresSession && !this.hasConversation)) {
      return { outcome: "failed", error: "This Claude command is unavailable in this conversation." };
    }
    return this.submitPrompt(args ? `/${command.name} ${args}` : `/${command.name}`, context);
  }

  run(text: string, context: ProviderTurn): Promise<TurnResult> {
    // Keep a plain prompt literal even when it starts with native slash syntax.
    return this.submitPrompt(context.literal ? text.replace(/^(\s*)\//, "$1\\/") : text, context);
  }

  private async submitPrompt(text: string, context: ProviderTurn): Promise<TurnResult> {
    if (this.closed) throw new Error("Claude session is closed");
    const active: ActiveTurn = {
      context, done: Promise.withResolvers(), tools: new Map(), hasAnswer: false, text, steers: new Map(), startedSteers: new Set(),
      submitted: false,
      prompt: {
        type: "user", uuid: randomUUID(), message: { role: "user", content: await claudeContent(text, context) }, parent_tool_use_id: null,
      },
    };
    this.active = active;
    try {
      if (!this.query) await this.prepare();
      if (this.query && this.verify) await this.verify(this.query);
      // One owner submits the prompt. Native wakes can start and change
      // permissions during configuration, so check again at the handoff.
      let configured = false;
      let corrected = false;
      for (;;) {
        if (context.signal.aborted) return { outcome: "interrupted" };
        if (this.closed) return failedTurn("Claude session closed before submission", active.diagnostic);
        if (this.mainTurn) {
          const result = await Promise.race([this.mainTurn.promise, active.done.promise]);
          if (result) return result;
          continue;
        }
        if (!context.settings) break;
        try {
          if (configured) {
            if (!this.permissionMode || this.permissionMode === claudePermissionMode(context.settings.options ?? {})) break;
            if (corrected) throw new Error("Claude changed the selected permission mode before submission.");
            corrected = true;
          }
          await this.configure(context.settings);
          configured = true;
        } catch (error) { return { outcome: "failed", error: errorMessage(error) }; }
      }
      active.submitted = true;
      this.runtimeSafety.submitted(active.text);
      this.prompts.emit("prompt", active.prompt);
      return await active.done.promise;
    } finally {
      this.finishMessage(active);
      clearTimeout(active.correlationTimer);
      if (this.owner === active) this.owner = undefined;
      this.active = undefined;
    }
  }

  async steer(text: string, input: SteeringInput) {
    const active = this.active ?? this.wake;
    if (!active || active.context.turnId !== input.turnId || this.owner !== active || !this.query || active.context.signal.aborted) throw new SteeringRejected("Claude is not accepting steering input yet; queue the message instead");
    try { await this.verify?.(this.query); }
    catch (error) { throw new SteeringRejected(errorMessage(error)); }
    const content = await claudeContent(input.literal ? text.replace(/^(\s*)\//, "$1\\/") : text, input)
      .catch(error => { throw new SteeringRejected(errorMessage(error)); });
    if ((this.active ?? this.wake) !== active || this.owner !== active || active.context.signal.aborted) throw new SteeringRejected("The Claude turn finished before steering");
    const uuid = randomUUID();
    active.steers.set(uuid, input.report);
    this.prompts.emit("prompt", { type: "user", uuid, message: { role: "user", content }, parent_tool_use_id: null, priority: "next" } satisfies SDKUserMessage);
    input.report({ status: "accepted" });
  }

  private async configure(settings: ChatSettings) {
    const { model, options = {} } = settings;
    const { permissions, agentMode } = options;
    const mode = claudePermissionMode(options);
    if (mode === "auto" && !claudeAutoAllowed(await this.readSettings())) {
      throw new Error("Claude does not currently allow Auto-review.");
    }
    if (mode === "bypassPermissions" && (!this.fullAccessAvailable || !claudeFullAccessAvailable(await this.readSettings()))) {
      throw new Error("Claude does not currently allow Full access.");
    }
    const selected = permissions === undefined && agentMode === undefined ? undefined : mode;
    if (selected !== this.sentMode || this.permissionMode !== undefined && this.permissionMode !== mode) {
      this.sentMode = null;
      this.permissionMode = undefined;
      try {
        const response = await this.query!.setPermissionMode!(mode);
        if (response?.mode) this.permissionMode = response.mode;
        if (this.permissionMode !== undefined && this.permissionMode !== mode) throw new Error("Claude refused to apply the selected permission mode.");
        this.sentMode = selected;
      } finally {
        this.config.onTelemetryChanged?.("metadata");
      }
    }
    await this.applyFlags(this.query!, { model, options: { ...options } });
  }

  async configureLive(settings: ChatSettings) {
    const query = this.query;
    const active = this.active ?? this.wake;
    if (!query?.applyFlagSettings || !active?.submitted || this.owner !== active || active.context.signal.aborted) throw new Error("Native turn is not ready for live settings");
    await this.applyFlags(query, { ...this.sent, options: { ...this.sent.options, ...settings.options } });
  }

  private async applyFlags(query: ClaudeQuery, settings: ChatSettings) {
    const flags = claudeFlagChanges(this.sent, settings, this.uncertainFlags);
    try {
      if (Object.keys(flags).length) await query.applyFlagSettings!(flags);
      this.sent = settings;
      this.uncertainFlags = undefined;
    } catch (error) {
      this.uncertainFlags = flags;
      throw error;
    } finally {
      this.observeSettings(flags);
    }
  }

  appliedSettings(): ChatSettings | undefined {
    if (!this.permissionMode) return this.observed;
    const options = { ...this.observed?.options };
    if (this.permissionMode === "plan") options.agentMode = "plan";
    else options.permissions = this.permissionMode;
    return { ...this.observed, options };
  }

  private observeNativeSettings(message: SDKMessage) {
    if (message.type === "system" && message.subtype === "status" && message.permissionMode) {
      this.permissionMode = message.permissionMode;
    } else if (message.type === "result" || (message.type === "system" && message.subtype === "init")) {
      if (message.type === "system") {
        if (message.permissionMode) this.permissionMode = message.permissionMode;
        if (message.model && message.model !== this.observed?.model) {
          ++this.settingsRevision;
          this.observed = { model: message.model };
        }
      } else {
        this.observeSettings();
      }
      const speed = message.fast_mode_state;
      if (speed) {
        const options = { ...this.observed?.options, speed: speed === "on" ? "fast" : speed === "off" ? "normal" : speed };
        this.observed = { ...this.observed, options };
      }
    } else return;
    this.config.onTelemetryChanged?.("metadata");
  }

  private observeSettings(flags: ClaudeFlags = {}) {
    const query = this.query;
    const revision = ++this.settingsRevision;
    if (this.observed && Object.keys(flags).length) {
      const options = { ...this.observed.options };
      if (flags.fastMode !== undefined) delete options.speed;
      if (flags.effortLevel !== undefined || flags.ultracode !== undefined) {
        delete options.effort;
        delete options.ultracode;
      }
      this.observed = flags.model !== undefined ? undefined : { ...this.observed, options };
      this.config.onTelemetryChanged?.("metadata");
    }
    if (!query?.getSettings) return;
    // Observations must never delay a prompt or outlive a newer read.
    void readApplied(query).then(applied => {
      if (!applied || this.closed || this.query !== query || revision !== this.settingsRevision) return;
      const options = { ...this.observed?.options };
      delete options.effort;
      delete options.ultracode;
      if (applied.effort) options.effort = applied.effort;
      if (applied.ultracode !== undefined) options.ultracode = applied.ultracode;
      this.observed = { model: applied.model, options };
      this.config.onTelemetryChanged?.("metadata");
    }).catch(() => {});
  }

  permissionSummary() { return this.permissionMode; }

  async readContext(): Promise<ContextWindow | undefined> {
    const query = this.query;
    if (!query) return;
    if (!query.getContextUsage) throw new Error("Context usage is unsupported by this Claude runtime");
    const model = this.observed?.model ?? this.sent.model ?? this.config.model;
    const nativeSessionId = this.nativeSessionId;
    const usage = await query.getContextUsage({ detail: "summary" });
    const value = contextWindow(usage?.totalTokens, usage?.rawMaxTokens ?? usage?.maxTokens);
    return value ? { ...value, model, nativeSessionId } : undefined;
  }

  private inventory?: ClaudeConnections;
  private preparing?: Promise<void>;
  private prepare() {
    return this.preparing ??= this.start(this.lifetime.signal).finally(() => { this.preparing = undefined; });
  }
  async connections() {
    if (!this.query) await this.prepare();
    if (!this.query) throw new Error("Claude runtime is unavailable");
    await this.verify?.(this.query);
    return this.inventory ??= new ClaudeConnections(this.query);
  }

  async interrupt(turnId: string): Promise<void> {
    const active = this.active ?? this.wake;
    if (!active || active.context.turnId !== turnId || !this.query) return;
    for (const [uuid, report] of active.steers) {
      if (active.startedSteers.has(uuid)) continue;
      if (!await this.query.cancelAsyncMessage?.(uuid)) throw new Error("Claude could not confirm cancellation of queued steering input");
      report({ status: "rejected", detail: "Steering input was cancelled by Stop." });
      active.steers.delete(uuid);
    }
    if (!active.submitted || (active.heldSuccess && this.owner !== active && !active.steers.size)) {
      active.done.resolve({ outcome: "interrupted" });
    } else if (this.owner === active) {
      await this.query.interrupt();
    } else if (active.prompt && await this.query.cancelAsyncMessage?.(active.prompt.uuid)) {
      active.done.resolve({ outcome: "interrupted" });
    } else if (this.active === active) {
      // The manager retires the runtime if Claude cannot confirm that the queued prompt was recalled.
      throw new Error("Claude could not confirm cancellation of the queued prompt");
    }
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.lifetime.abort();
      this.query?.close();
    }
    await this.pump;
  }

  private async start(signal: AbortSignal): Promise<void> {
    this.fullAccessAvailable = claudeFullAccessAvailable(await this.readSettings());
    if (signal.aborted) return;
    if (this.closed) throw new Error("Claude session is closed");
    const prompts = on(this.prompts, "prompt", { signal: this.lifetime.signal });

    // The SDK owns provider framing, as in Paseo's Claude query launcher.
    // Keep one streaming-input query for the conversation so the SDK can deliver interrupts.
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for await (const [message] of prompts) yield message as SDKUserMessage;
    }

    try {
      this.query = this.launch({
        prompt: input(),
        options: {
          cwd: this.config.cwd,
          env: { CLAUDE_CODE_ARTIFACT: "1", ...this.config.shellEnv },
          model: this.config.model,
          resume: this.config.nativeSessionId,
          abortController: this.lifetime,
          includePartialMessages: true,
          systemPrompt: { type: "preset", preset: "claude_code", append: this.config.instructions },
          canUseTool: this.permission,
          // Keep the native ability to switch modes on this streaming query.
          // The actual mode is changed only by an explicitly selected setting.
          ...(this.fullAccessAvailable && { allowDangerouslySkipPermissions: true }),
          onElicitation: async (input, options) => {
            const interaction = mcpInteraction({ ...input, mode: input.mode ?? "form" });
            const request = this.config.request;
            return interaction && request ? mcpResponse(await request(interaction, options.signal)) : { action: "cancel" };
          },
          hooks: {
            Stop: [{ hooks: [async (input) => {
              if (input.hook_event_name === "Stop") this.runtimeSafety.observeSchedules(input.session_crons);
              return {};
            }] }],
          },
        },
      });
      this.config.onTelemetryChanged?.("context");
      this.pump = this.consume(this.query).finally(() => { void prompts.return?.(); });
    } catch (error) {
      void prompts.return?.();
      throw error;
    }
  }

  private async consume(query: ClaudeQuery): Promise<void> {
    let failure = "Claude Code ended before returning a result";
    try {
      for await (const message of query) {
        this.receivedRuntimeActivity = true;
        this.runtimeSafety.observe(message);
        const report = this.background.observe(message, toolId => {
          const active = this.owner;
          const tool = active?.tools.get(toolId);
          return tool ? { turnId: active?.context.turnId, command: tool.category === "command" ? tool.target : undefined } : undefined;
        });
        if (report) this.notifications.add(report);
        // Establish the continuation before releasing the last background wait.
        this.route(message);
        if (message.type === "system" && (message.subtype === "init" ||
            message.subtype === "session_state_changed" && message.state === "idle")) {
          for (const id of this.notifications) this.config.backgroundReported?.(id);
          this.notifications.clear();
        }
      }
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      const stopped = this.closed;
      this.inventory?.dispose();
      this.background.close();
      this.lifetime.abort();
      query.close();
      this.config.onTelemetryChanged?.("metadata");
      this.wake?.done.resolve(stopped ? { outcome: "interrupted" } : failedTurn(failure, this.wake.diagnostic));
      const diagnostic = this.active?.diagnostic;
      this.active?.done.resolve(stopped ? { outcome: "interrupted" } : failedTurn(failure, diagnostic));
    }
  }

  private finishMainTurn() {
    this.mainTurn?.resolve();
    this.mainTurn = undefined;
  }

  private route(message: SDKMessage): void {
    const local = this.active;
    const init = message.type === "system" && message.subtype === "init";
    const unclaimedReply = this.mainTurn && !replyTo(message)?.length &&
      (message.type === "assistant" && message.parent_tool_use_id === null || message.type === "result");
    if ((init && !local || unclaimedReply) && this.hasConversation && !this.owner && !this.wake) {
      this.config.openTurn?.(context => {
        const wake: ActiveTurn = { context, done: Promise.withResolvers(), text: "", steers: new Map(),
          startedSteers: new Set(), submitted: true, acknowledged: true, hasAnswer: false, tools: new Map() };
        this.wake = this.owner = wake;
        return wake.done.promise.finally(() => {
          if (this.wake === wake) this.wake = undefined;
          if (this.owner === wake) this.owner = undefined;
        });
      });
    }
    const active = this.wake ?? local;
    if (message.type === "system" && message.subtype === "session_state_changed" && message.state === "idle") {
      if (this.wake) {
        this.finishMessage(this.wake);
        this.wake.done.resolve({ outcome: "completed" });
        this.finishMainTurn();
      } else if (!this.owner && !local?.submitted) {
        // A wake during configuration can end after init without a reply or result.
        this.finishMainTurn();
      }
      return;
    }
    if (message.type === "rate_limit_event") {
      const observation = claudeUsageEvent(message.rate_limit_info);
      if (observation) this.config.onUsage?.(observation);
      return;
    }
    const lifecycle = commandLifecycle(message);
    if (lifecycle) {
      if (!active || (active.prompt?.uuid !== lifecycle.command_uuid && !active.steers.has(lifecycle.command_uuid))) return;
      if (active.steers.has(lifecycle.command_uuid)) {
        const uuid = lifecycle.command_uuid;
        if (lifecycle.state === "started") { this.markSteerStarted(active, uuid); this.claim(active); }
        if (lifecycle.state === "cancelled" || lifecycle.state === "discarded" || lifecycle.state === "refused") {
          active.steers.get(uuid)?.({ status: "rejected", detail: `Claude ${lifecycle.state} the steering input.` });
          active.steers.delete(uuid);
          active.startedSteers.delete(uuid);
          // A rejected steer does not turn an already successful original prompt into a failure.
          if (!active.steers.size && this.owner !== active && active.heldSuccess) active.done.resolve({ outcome: "completed" });
        }
        return;
      }
      this.acknowledge(active);
      if (lifecycle.state === "started") this.claim(active);
      if (lifecycle.state === "discarded" || lifecycle.state === "refused") {
        if (this.owner === active) this.finishMainTurn();
        active.done.resolve({ outcome: "failed", error: `Claude ${lifecycle.state} the prompt.` });
      }
      if (lifecycle.state === "cancelled" && this.owner !== active) active.done.resolve({ outcome: "interrupted" });
      return;
    }

    if (message.type === "system") this.observeNativeSettings(message);
    if (message.type === "system" && message.subtype === "init") {
      this.inventory?.changed();
      // Claude emits a main-stream init/result pair for autonomous work too.
      this.mainTurn ??= Promise.withResolvers<void>();
      this.nativeSessionId = message.session_id;
      active?.context.saveSessionId(message.session_id);
    }
    const promptIds = replyTo(message);
    const matches = active && promptIds?.some(id => id === active.prompt?.uuid || active.steers.has(id));
    if (matches && active) {
      for (const id of promptIds!) this.markSteerStarted(active, id);
      this.claim(active);
    }

    if (message.type === "result") {
      const owned = active && this.owner === active;
      if (owned && active.prompt && promptIds && !matches) return;
      this.observeNativeSettings(message);
      this.owner = undefined;
      this.finishMainTurn();
      if (!active) return;
      if (owned) {
        this.finishMessage(active);
        for (const id of promptIds ?? active.startedSteers) active.steers.delete(id);
        active.startedSteers.clear();
        // A queued SDK steer may become the next native turn. Keep the foreground
        // owner until all acknowledged steer messages have settled.
        if (active.steers.size && message.subtype === "success" && !message.is_error) {
          active.heldSuccess = true;
          this.hasConversation = true;
          this.resultText(active, message.uuid, message.result);
          active.hasAnswer = false;
          return;
        }
        this.receive(active, message);
        if (active.steers.size) {
          // The foreground failed, so do not leave accepted steers running
          // against a different native turn in the same runtime.
          this.lifetime.abort();
          this.query?.close();
        }
      }
      else if (active.submitted && !active.acknowledged && !active.correlationTimer) {
        // A legacy executable may emit only unlabeled results. Fail clearly
        // if no correlated acknowledgement follows, since the result could
        // belong to a wake-up rather than to the submitted prompt.
        active.correlationTimer = setTimeout(() => {
          active.done.resolve({ outcome: "failed", error: "Claude did not identify the submitted prompt. Update Claude Code and try again." });
          this.lifetime.abort();
          this.query?.close();
        }, CORRELATION_GRACE_MS);
      }
    } else if (active && this.owner === active && (!active.prompt || !promptIds || matches)) {
      this.receive(active, message);
    }
  }

  private markSteerStarted(active: ActiveTurn, uuid: string): void {
    if (!active.steers.has(uuid) || active.startedSteers.has(uuid)) return;
    active.startedSteers.add(uuid);
    active.steers.get(uuid)?.({ status: "applied" });
  }

  private acknowledge(active: ActiveTurn): void {
    active.acknowledged = true;
    clearTimeout(active.correlationTimer);
  }

  private claim(active: ActiveTurn): void {
    this.acknowledge(active);
    this.mainTurn ??= Promise.withResolvers<void>();
    this.owner = active;
  }

  private receive(active: ActiveTurn, message: SDKMessage): void {
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      const { event } = message;
      if (event.type === "message_start") {
        this.nativeMessage(active, event.message.id);
        return;
      }
      const native = active.message;
      if (!native) return;
      if (event.type === "content_block_start") {
        native.blockIndex = event.index;
        const block = event.content_block;
        if (block.type === "text") {
          const text = textBlock(native, event.index);
          text.emittedLength += block.text.length;
          this.delta(active, text.itemId, block.text);
        } else if (block.type === "thinking") {
          this.reasoning(active, native, event.index, block.thinking);
        } else if (block.type === "tool_use") {
          this.tool(active, block.id, block.name, block.input);
        }
      }
      if (event.type === "content_block_delta") {
        native.blockIndex = event.index;
        if (event.delta.type === "text_delta") {
          const text = textBlock(native, event.index);
          text.emittedLength += event.delta.text.length;
          this.delta(active, text.itemId, event.delta.text);
        } else if (event.delta.type === "thinking_delta") {
          const itemId = this.reasoning(active, native, event.index);
          if (itemId) active.context.update({ type: "activity.delta", itemId, channel: "detail", delta: event.delta.thinking });
        }
      }
      if (event.type === "content_block_stop") {
        const thought = native.reasoning.get(event.index);
        if (thought && !thought.completed) {
          thought.completed = true;
          active.context.update({ type: "activity.updated", itemId: thought.itemId, category: "reasoning", name: "Reasoning", status: "completed" });
        }
      } else if (event.type === "message_delta" && event.delta.stop_reason) {
        native.stopReason = event.delta.stop_reason;
      } else if (event.type === "message_stop") {
        native.stopped = true;
        if (native.nextIndex > 0) this.finishMessage(active);
      }
    } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
      const { id, content } = message.message;
      if (message.error) {
        if (message.error === "rate_limit") this.config.onUsage?.({ type: "refresh" });
        active.diagnostic = {
          code: message.error,
          text: content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"),
        };
        return;
      }
      if (message.usage_report?.rate_limits) {
        const windows = claudeQuotaWindows(message.usage_report.rate_limits);
        if (windows.length) this.config.onUsage?.({ type: "update", windows });
      }
      const native = this.nativeMessage(active, id);
      // The SDK emits a one-block assistant snapshot before the matching stream block stops.
      // An aggregate snapshot instead indexes its blocks from the start of the native message.
      const start = content.length === 1 ? native.blockIndex ?? native.nextIndex : 0;
      native.nextIndex = Math.max(native.nextIndex, start + content.length);
      native.blockIndex = undefined;
      for (const [offset, block] of content.entries()) {
        const index = start + offset;
        if (block.type === "text") {
          const text = textBlock(native, index);
          this.delta(active, text.itemId, block.text.slice(text.emittedLength));
          text.emittedLength = block.text.length;
          text.text = block.text;
          const citations: WebCitation[] = [];
          for (const citation of block.citations ?? []) {
            // Search-result sources are not necessarily URLs; the manager validates them.
            if (citation.type === "web_search_result_location" || citation.type === "search_result_location") {
              citations.push({ url: citation.type === "web_search_result_location" ? citation.url : citation.source,
                ...(citation.title && { title: citation.title }) });
            }
          }
          text.citations = citations;
        } else if (block.type === "thinking") {
          const itemId = `${id}:thinking:${index}`;
          active.context.update({ type: "activity.updated", itemId, category: "reasoning", name: "Reasoning", status: "completed", detail: block.thinking });
          native.reasoning.set(index, { itemId, completed: true });
        } else if (block.type === "tool_use") {
          this.tool(active, block.id, block.name, block.input);
        }
      }
      if (message.message.stop_reason) {
        native.stopReason = message.message.stop_reason;
        this.finishMessage(active);
      }
    } else if (message.type === "user" && message.parent_tool_use_id == null && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        const tool = active.tools.get(block.tool_use_id);
        if (!tool) continue;
        active.tools.delete(block.tool_use_id);
        active.context.update(claudeToolResult(tool, block.content, !!block.is_error));
      }
    } else if (message.type === "system" && message.subtype === "status" && message.status === "compacting") {
      if (!active.compactionId) {
        active.compactionId = `compaction:${message.uuid}`;
        active.context.update({ type: "activity.updated", itemId: active.compactionId, category: "compaction", name: "Context", status: "running" });
      }
    } else if (message.type === "system" && message.subtype === "compact_boundary") {
      active.context.update({ type: "activity.updated", itemId: active.compactionId ?? `compaction:${message.uuid}`,
        category: "compaction", name: "Context", status: "completed" });
      active.compactionId = undefined;
    } else if (message.type === "system" && message.subtype === "status" && message.compact_result === "failed" && active.compactionId) {
      active.context.update({ type: "activity.updated", itemId: active.compactionId, category: "compaction", name: "Context",
        status: "failed", detail: message.compact_error });
      active.compactionId = undefined;
    } else if (message.type === "system" && message.subtype === "task_progress" && message.tool_use_id) {
      // Only progress explicitly tied to a foreground tool is attributed here.
      const tool = active.tools.get(message.tool_use_id);
      if (tool?.category === "subagent") {
        const progress = message.summary || message.description;
        active.context.update({ ...tool, progress });
      }
    } else if (message.type === "result") {
      active.context.saveSessionId(message.session_id);
      if (message.subtype === "success" && !message.is_error) {
        this.hasConversation = true;
        this.resultText(active, message.uuid, message.result);
        active.done.resolve({ outcome: "completed" });
      } else {
        const error = message.subtype === "success" ? message.result : message.errors?.join("\n");
        active.done.resolve(failedTurn(error, active.diagnostic));
      }
    }
  }

  private resultText(active: ActiveTurn, itemId: string, text: string): void {
    if (text && !active.hasAnswer) active.context.update({ type: "message.completed", itemId, text, phase: "final" });
  }

  private nativeMessage(active: ActiveTurn, id: string): NativeMessage {
    if (active.message?.id === id) return active.message;
    this.finishMessage(active);
    active.message = { id, nextIndex: 0, texts: new Map(), reasoning: new Map() };
    return active.message;
  }

  private finishMessage(active: ActiveTurn): void {
    const native = active.message;
    if (!native) return;
    const phase = native.stopReason === "tool_use" ? "commentary" : native.stopReason === "end_turn" ? "final" : undefined;
    for (const { itemId, text, citations, emittedLength } of native.texts.values()) {
      if (emittedLength && phase !== "commentary") active.hasAnswer = true;
      if (native.stopped || text !== undefined) active.context.update({ type: "message.completed", itemId, text, phase,
        ...(citations?.length && { citations }) });
    }
    active.message = undefined;
  }

  private reasoning(active: ActiveTurn, native: NativeMessage, index: number, detail?: string): string | undefined {
    const existing = native.reasoning.get(index);
    if (existing) return existing.completed ? undefined : existing.itemId;
    const itemId = `${native.id}:thinking:${index}`;
    native.reasoning.set(index, { itemId, completed: false });
    active.context.update({ type: "activity.updated", itemId, category: "reasoning", name: "Reasoning", status: "running", detail });
    return itemId;
  }

  private tool(active: ActiveTurn, id: string, name: string, input: unknown): void {
    const update = claudeTool(id, name, input);
    active.tools.set(id, update);
    active.context.update(update);
  }

  private delta(active: ActiveTurn, itemId: string, delta: string): void {
    if (!delta) return;
    active.context.update({ type: "message.delta", itemId, delta });
  }

  private readonly permission: CanUseTool = async (name, input, options) => {
    const request = this.owner && !options.agentID ? this.owner.context.request : this.config.request;
    if (!request || this.lifetime.signal.aborted) return { behavior: "deny", message: "Provider session is closed" };
    if (name === "AskUserQuestion") {
      const questions = questionsFrom(input.questions);
      if (!questions.length) return { behavior: "deny", message: "Unsupported question format" };
      const response = await request({ kind: "question", questions }, options.signal);
      if ("answers" in response) {
        const answers = Object.fromEntries(questions.map(({ id, prompt }) => [
          (input.questions as { question: string }[])[Number(id)]?.question ?? prompt,
          response.answers[id]?.join(", "),
        ]));
        return { behavior: "allow", updatedInput: { ...input, answers } };
      }
    } else {
      // Approval requires the original input. As in Paseo, tool timeline previews
      // are separate from permission requests. The daemon cancels oversized requests.
      const detail = claudeApprovalDetail(name, input);
      const response = await request({
        kind: "approval", title: options.title || `Allow ${name}?`, detail,
        description: options.description, reason: options.decisionReason, blockedPath: options.blockedPath,
        itemId: options.toolUseID, choices: APPROVALS,
      }, options.signal);
      if ("choice" in response && response.choice === "allow") return { behavior: "allow", updatedInput: input };
    }
    return { behavior: "deny", message: "The user declined or the request was cancelled" };
  };
}

function claudeApprovalDetail(name: string, input: Record<string, unknown>): ApprovalDetail {
  if (name === "Bash" && typeof input.command === "string") {
    const { command, ...other } = input;
    return { kind: "command", command: command as string,
      ...(Object.keys(other).length && { toolInput: JSON.stringify(other) }) };
  }
  return { kind: "tool", tool: name, input: JSON.stringify(input) };
}

function failedTurn(error?: string, diagnostic?: ActiveTurn["diagnostic"]): TurnResult {
  const message = (error?.trim() || diagnostic?.text.trim() || "Claude Code did not complete the turn.");
  const errorCode = diagnostic?.code === "authentication_failed" ||
    /^not logged in\s*[·.]?\s*please run \/login\.?$/i.test(message) ? "authentication_required" :
    diagnostic?.code === "rate_limit" ? "rate_limit" : undefined;
  return { outcome: "failed", error: message, ...(errorCode ? { errorCode } : {}) };
}

async function* emptyInput(signal?: AbortSignal): AsyncGenerator<SDKUserMessage> {
  // Closing stdin retires the SDK query before follow-up control requests.
  if (signal && !signal.aborted) await new Promise<void>(resolve =>
    signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function discoverClaudeCommands(
  launch: QueryFactory, cwd: string, signal?: AbortSignal,
): Promise<ProviderCommand[]> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) return [];
  signal?.addEventListener("abort", abort, { once: true });
  let query: ClaudeQuery | undefined;
  try {
    // Discover project commands without a prompt or a resumable conversation.
    query = launch({
      prompt: emptyInput(),
      options: {
        cwd, abortController: controller,
        persistSession: false, tools: [], canUseTool: async () => ({ behavior: "deny", message: "Command discovery" }),
      },
    });
    return await claudeCommands(query, controller.signal);
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.abort();
    query?.close();
  }
}

async function claudeCommands(query: ClaudeQuery, signal: AbortSignal): Promise<ProviderCommand[]> {
  if (!query.supportedCommands) return [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  return new Promise<ProviderCommand[]>((resolve, reject) => {
    const stop = () => reject(new Error("Claude command discovery timed out or closed."));
    if (deadline.aborted) return stop();
    deadline.addEventListener("abort", stop, { once: true });
    void query.supportedCommands!().then((entries) => {
      const commands = new Map<string, ProviderCommand>();
      // The live SDK is authoritative for its command catalog.
      for (const entry of entries) {
        if (!/^[a-z\d][a-z\d_:-]*$/i.test(entry.name)) continue;
        if (commands.has(entry.name) && !entry.builtin) continue;
        commands.set(entry.name, {
          kind: entry.builtin ? "native" : "skill",
          id: `${entry.builtin ? "native" : "skill"}:${entry.name}`, name: entry.name, description: entry.description,
          ...(entry.aliases?.length && { aliases: entry.aliases.filter(name => /^[a-z\d][a-z\d_:-]*$/i.test(name)) }),
          ...(entry.argumentHint ? { argumentHint: entry.argumentHint } : {}),
          ...(entry.builtin && entry.name === "compact" ? { requiresSession: true } : {}),
        });
      }
      return [...commands.values()];
    }).then(resolve, reject).finally(() => deadline.removeEventListener("abort", stop));
  });
}

interface CommandLifecycle {
  type: "command_lifecycle";
  command_uuid: string;
  state: "queued" | "started" | "completed" | "cancelled" | "discarded" | "refused";
}

function commandLifecycle(message: SDKMessage): CommandLifecycle | undefined {
  // The native CLI sends lifecycle frames through the SDK iterator even though
  // the published SDKMessage union does not yet include them.
  const frame = message as SDKMessage | CommandLifecycle;
  return frame.type === "command_lifecycle" && typeof frame.command_uuid === "string" ? frame : undefined;
}

function replyTo(message: SDKMessage): readonly string[] | undefined {
  if (message.type !== "result" && message.type !== "assistant" && message.type !== "stream_event") return undefined;
  if ("parent_tool_use_id" in message && message.parent_tool_use_id !== null) return undefined;
  return message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : undefined);
}

function questionsFrom(input: unknown): Question[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((question: unknown, index) => {
    if (!question || typeof question !== "object" || !("question" in question) ||
      typeof question.question !== "string") return [];
    const options = "options" in question && Array.isArray(question.options)
      ? question.options.flatMap((option: unknown) => {
        if (!option || typeof option !== "object" || !("label" in option) || typeof option.label !== "string") return [];
        const description = "description" in option && typeof option.description === "string"
          ? option.description : undefined;
        return [{ id: option.label, label: option.label, description, ...("preview" in option && typeof option.preview === "string" && { preview: option.preview }) }];
      })
      : [];
    return [{
      id: String(index),
      prompt: question.question,
      header: "header" in question && typeof question.header === "string" ? question.header : undefined,
      options,
      multiple: "multiSelect" in question && question.multiSelect === true,
      allowOther: true,
    }];
  });
}

async function claudeContent(text: string, input: PromptInput): Promise<SDKUserMessage["message"]["content"]> {
  const prompt = attachmentPrompt(text, input, ATTACHMENT_INPUTS);
  if (!prompt.native.length) return prompt.text;
  const blocks: Array<{ type: "text"; text: string } |
    { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string }; title: string } |
    { type: "image"; source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } }> = [];
  if (prompt.text && !text.startsWith("/")) blocks.push({ type: "text", text:prompt.text });
  for (const file of prompt.native) {
    const data = (await readFile(file.path)).toString("base64");
    if (file.mimeType === "application/pdf") blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data }, title: file.name });
    else blocks.push({ type: "image", source: { type: "base64", media_type: file.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data } });
  }
  if (text.startsWith("/")) blocks.push({ type: "text", text:prompt.text });
  return blocks as SDKUserMessage["message"]["content"];
}
