import { execFile } from "node:child_process";
import { mcpInteraction, mcpResponse } from "../elicitation.js";
import { claudeTool, claudeToolOutput } from "./activity.js";
import { readFile } from "node:fs/promises";
import { IMAGE_ATTACHMENT_MIME_TYPES } from "@unimux/agent-protocol";
import { SteeringRejected, type ResolvedAttachment, type SteeringInput } from "../types.js";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter, on } from "node:events";
import { promisify } from "node:util";
import type {
  EffortLevel, CanUseTool, Options, Query, SDKMessage, SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalChoice, ApprovalDetail, ChatSettings, ProviderDetails, ProviderCommand, Question, TurnResult, WebCitation, ToolUpdate } from "@unimux/agent-protocol";
import { errorMessage } from "../../errors.js";
import type { Provider, ProviderConfig, ProviderSession, ProviderTurn } from "../types.js";
import { claudeUsageEvent, readClaudeUsage } from "./usage.js";
import { claudeAuth } from "./auth.js";
import { claudeExecutable } from "./executable.js";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

const execFileAsync = promisify(execFile);
const APPROVALS: ApprovalChoice[] = [
  { id: "allow", label: "Approve once", effect: "allow", scope: "once" },
  { id: "deny", label: "Deny", effect: "deny" },
];
const CORRELATION_GRACE_MS = 5000;

type ClaudeQuery = Pick<Query, typeof Symbol.asyncIterator | "interrupt" | "close"> & {
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  supportedCommands?: Query["supportedCommands"];
} & Partial<Pick<Query, "applyFlagSettings" | "setPermissionMode" | "supportedModels">>;
type QueryFactory = (options: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

interface ActiveTurn {
  context: ProviderTurn;
  done: PromiseWithResolvers<TurnResult>;
  prompt: SDKUserMessage & { uuid: string };
  text: string;
  steers: Map<string, SteeringInput["report"]>;
  heldSuccess?: true;
  startedSteers: Set<string>;
  prepared?: true;
  submitted: boolean;
  acknowledged?: boolean;
  correlationTimer?: NodeJS.Timeout;
  messageId?: string;
  streamed: Map<string, Map<number, number>>;
  tools: Map<string, ToolUpdate>;
  reasoning: Map<number, { itemId: string; completed: boolean }>;
  compactionId?: string;
  hasText: boolean;
  diagnostic?: { code: string; text: string };
}

export function claudeProvider(options: {
  executable?: string;
  loadQuery?: () => Promise<QueryFactory>;
} = {}): Provider {
  const load = options.loadQuery ?? (async () => (await import("@anthropic-ai/claude-agent-sdk")).query);
  const executable = () => claudeExecutable(options.executable);
  return {
    id: "claude",
    name: "Claude Code",
    capabilities: { steer: true, attachmentMimeTypes: [...IMAGE_ATTACHMENT_MIME_TYPES, "application/pdf"] },
    ...claudeAuth(executable),
    readUsage: readClaudeUsage,
    async details(): Promise<ProviderDetails> {
      const launch = await load();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      const query = launch({ prompt: emptyInput(), options: { cwd: homedir(), persistSession: false,
        pathToClaudeCodeExecutable: executable(), abortController: controller, tools: [] } });
      try {
        const models = await query.supportedModels!();
        const defaultId = models.find(model => model.value === "default")?.resolvedModel;
        const namedModels = models.filter(model => model.value && model.value !== "default");
        const preferred = namedModels.find(model => (model.resolvedModel || model.value) === defaultId) ?? namedModels[0];
        return {
          modes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan", permissionLabel: "Plan permissions" }],
          models: namedModels.map(model => ({
            id: model.value, name: model.displayName, isDefault: model === preferred,
            efforts: model.supportedEffortLevels ?? [],
            speeds: [{ id: "normal", name: "Normal" }, ...(model.supportsFastMode ? [{ id: "fast", name: "Fast" }] : [])],
            permissions: [
              { id: "default", name: "Default permissions" }, { id: "acceptEdits", name: "Accept edits" },
              { id: "dontAsk", name: "Deny unapproved tools" },
              ...(model.supportsAutoMode ? [{ id: "auto", name: "Auto-review" }] : []),
            ],
          })),
        };
      } finally {
        clearTimeout(timer);
        controller.abort();
        query.close();
      }
    },
    async commands(cwd) {
      return discoverClaudeCommands(await load(), executable(), cwd);
    },
    async probe() {
      try {
        const { stdout } = await execFileAsync(executable(), ["--version"], { timeout: 5000, windowsHide: true });
        return { available: true, detail: stdout.trim() };
      } catch (error) {
        return { available: false, detail: errorMessage(error) };
      }
    },
    async open(config) {
      return new ClaudeSession(config, executable(), await load());
    },
  };
}

class ClaudeSession implements ProviderSession {
  private readonly prompts = new EventEmitter();
  private readonly lifetime = new AbortController();
  private readonly runtimeSafety = new ClaudeRuntimeSafety();
  private active?: ActiveTurn;
  private owner?: ActiveTurn;
  private mainTurnInFlight = false;
  private query?: ClaudeQuery;
  private applied: ChatSettings = {};
  private pump?: Promise<void>;
  private hasConversation: boolean;

  constructor(
    private readonly config: ProviderConfig,
    private readonly executable: string,
    private readonly launch: QueryFactory,
  ) {
    this.hasConversation = !!config.nativeSessionId;
  }

  get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  canReleaseIdle(): boolean {
    return !this.active && !this.mainTurnInFlight && (!this.query || this.runtimeSafety.canRelease());
  }

  commands() {
    return this.query ? claudeCommands(this.query, this.lifetime.signal) : Promise.resolve(undefined);
  }

  async runCommand(id: string, args: string, context: ProviderTurn): Promise<TurnResult> {
    let available: ProviderCommand[];
    try {
      available = this.query ? await claudeCommands(this.query, context.signal) :
        await discoverClaudeCommands(this.launch, this.executable, this.config.cwd, context.signal);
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
      context, done: Promise.withResolvers(), streamed: new Map(), tools: new Map(), reasoning: new Map(), hasText: false, text, steers: new Map(), startedSteers: new Set(),
      submitted: false,
      prompt: {
        type: "user", uuid: randomUUID(), message: { role: "user", content: await claudeContent(text, context.attachments) }, parent_tool_use_id: null,
      },
    };
    this.active = active;
    try {
      if (!this.query) this.start();
      if (context.settings) await this.configure(context.settings);
      if (context.signal.aborted) return { outcome: "interrupted" };
      active.prepared = true;
      this.submit(active);
      return await active.done.promise;
    } finally {
      clearTimeout(active.correlationTimer);
      if (this.owner === active) this.owner = undefined;
      this.active = undefined;
    }
  }

  async steer(text: string, input: SteeringInput) {
    const active = this.active;
    if (!active || this.owner !== active || !this.query || active.context.signal.aborted) throw new SteeringRejected("Claude is not accepting steering input yet; queue the message instead");
    const content = await claudeContent(input.literal ? text.replace(/^(\s*)\//, "$1\\/") : text, input.attachments)
      .catch(error => { throw new SteeringRejected(errorMessage(error)); });
    if (this.active !== active || this.owner !== active || active.context.signal.aborted) throw new SteeringRejected("The Claude turn finished before steering");
    const uuid = randomUUID();
    active.steers.set(uuid, input.report);
    this.prompts.emit("prompt", { type: "user", uuid, message: { role: "user", content }, parent_tool_use_id: null, priority: "next" } satisfies SDKUserMessage);
    input.report({ status: "accepted" });
  }

  private async configure(settings: ChatSettings) {
    const { model, effort, speed, permissions, agentMode } = settings;
    const flags: Parameters<Query["applyFlagSettings"]>[0] = {};
    if (model && model !== this.applied.model) flags.model = model === "default" ? null : model;
    if (effort !== this.applied.effort) flags.effortLevel = !effort || effort === "default" ? null : effort as EffortLevel;
    if (speed !== this.applied.speed) flags.fastMode = speed === "fast";
    if (Object.keys(flags).length) await this.query!.applyFlagSettings!(flags);
    if (permissions !== this.applied.permissions || agentMode !== this.applied.agentMode) {
      const mode = agentMode === "plan" ? "plan" : permissions ?? "default";
      if (mode !== "plan" && mode !== "default" && mode !== "acceptEdits" && mode !== "auto" && mode !== "dontAsk") {
        throw new Error("Unsupported Claude permission mode");
      }
      await this.query!.setPermissionMode!(mode);
    }
    this.applied = { model, effort, speed, permissions, agentMode };
  }

  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active || !this.query) return;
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
    } else if (await this.query.cancelAsyncMessage?.(active.prompt.uuid)) {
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

  private start(): void {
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
          model: this.config.model,
          resume: this.config.nativeSessionId,
          pathToClaudeCodeExecutable: this.executable,
          abortController: this.lifetime,
          includePartialMessages: true,
          systemPrompt: { type: "preset", preset: "claude_code" },
          canUseTool: this.permission,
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
        this.runtimeSafety.observe(message);
        this.route(message);
      }
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      const stopped = this.closed;
      this.lifetime.abort();
      query.close();
      const diagnostic = this.active?.diagnostic;
      this.active?.done.resolve(stopped ? { outcome: "interrupted" } : failedTurn(failure, diagnostic));
    }
  }

  private submit(active: ActiveTurn): void {
    if (!active.prepared || this.mainTurnInFlight || active.submitted || active.context.signal.aborted) return;
    active.submitted = true;
    this.runtimeSafety.submitted(active.text);
    this.prompts.emit("prompt", active.prompt);
  }

  private route(message: SDKMessage): void {
    const active = this.active;
    if (message.type === "rate_limit_event") {
      this.config.onUsage?.(claudeUsageEvent(message.rate_limit_info));
      return;
    }
    const lifecycle = commandLifecycle(message);
    if (lifecycle) {
      if (!active || (active.prompt.uuid !== lifecycle.command_uuid && !active.steers.has(lifecycle.command_uuid))) return;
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
      if (lifecycle.state === "cancelled" && this.owner !== active) active.done.resolve({ outcome: "interrupted" });
      return;
    }

    if (message.type === "system" && message.subtype === "init") {
      // Claude emits a main-stream init/result pair for autonomous work too.
      this.mainTurnInFlight = true;
      active?.context.saveSessionId(message.session_id);
    }
    const promptIds = replyTo(message);
    const matches = active && promptIds?.some(id => id === active.prompt.uuid || active.steers.has(id));
    if (matches && active) {
      for (const id of promptIds!) this.markSteerStarted(active, id);
      this.claim(active);
    }

    if (message.type === "result") {
      const owned = active && this.owner === active;
      if (owned && promptIds && !matches) return;
      this.owner = undefined;
      this.mainTurnInFlight = false;
      if (!active) return;
      if (owned) {
        for (const id of promptIds ?? active.startedSteers) active.steers.delete(id);
        active.startedSteers.clear();
        // A queued SDK steer may become the next native turn. Keep the foreground
        // owner until all acknowledged steer messages have settled.
        if (active.steers.size && message.subtype === "success" && !message.is_error) {
          active.heldSuccess = true;
          this.hasConversation = true;
          if (!active.hasText) {
            this.delta(active, message.uuid, message.result);
            active.context.update({ type: "message.completed", itemId: message.uuid });
          }
          active.hasText = false;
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
      else if (!active.submitted) this.submit(active);
      else if (!active.acknowledged && !active.correlationTimer) {
        // A legacy executable may emit only unlabeled results. Fail clearly
        // if no correlated acknowledgement follows, since the result could
        // belong to a wake-up rather than to the submitted prompt.
        active.correlationTimer = setTimeout(() => {
          active.done.resolve({ outcome: "failed", error: "Claude did not identify the submitted prompt. Use the bundled Claude Code executable." });
          this.lifetime.abort();
          this.query?.close();
        }, CORRELATION_GRACE_MS);
      }
    } else if (active && this.owner === active && (!promptIds || matches)) {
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
    this.mainTurnInFlight = true;
    this.owner = active;
  }

  private receive(active: ActiveTurn, message: SDKMessage): void {
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      const { event } = message;
      if (event.type === "message_start") {
        active.messageId = event.message.id;
        active.reasoning.clear();
      }
      if (event.type === "content_block_start" && active.messageId) {
        const block = event.content_block;
        if (block.type === "thinking") {
          this.reasoning(active, event.index, block.thinking);
        } else if (block.type === "tool_use") {
          this.tool(active, block.id, block.name, block.input);
        }
      }
      if (event.type === "content_block_delta" && active.messageId) {
        if (event.delta.type === "text_delta") {
          const itemId = active.messageId;
          const blocks = active.streamed.get(itemId) ?? new Map<number, number>();
          blocks.set(event.index, (blocks.get(event.index) ?? 0) + event.delta.text.length);
          active.streamed.set(itemId, blocks);
          this.delta(active, itemId, event.delta.text);
        } else if (event.delta.type === "thinking_delta") {
          const itemId = this.reasoning(active, event.index);
          if (itemId) active.context.update({ type: "activity.delta", itemId, channel: "detail", delta: event.delta.thinking });
        }
      }
      if (event.type === "content_block_stop") {
        const thought = active.reasoning.get(event.index);
        if (thought && !thought.completed) {
          thought.completed = true;
          active.context.update({ type: "activity.updated", itemId: thought.itemId, category: "reasoning", name: "Reasoning", status: "completed" });
        }
      }
    } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
      const { id, content } = message.message;
      if (message.error) {
        active.diagnostic = {
          code: message.error,
          text: content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"),
        };
        return;
      }
      const blocks = active.streamed.get(id);
      const citations: WebCitation[] = [];
      for (const [index, block] of content.entries()) {
        if (block.type === "text") {
          this.delta(active, id, block.text.slice(blocks?.get(index) ?? 0));
          for (const citation of block.citations ?? []) {
            // Search-result sources are not necessarily URLs; the manager validates them.
            if (citation.type === "web_search_result_location" || citation.type === "search_result_location") {
              citations.push({ url: citation.type === "web_search_result_location" ? citation.url : citation.source,
                ...(citation.title && { title: citation.title }) });
            }
          }
        } else if (block.type === "thinking") {
          const thought = active.messageId === id ? active.reasoning.get(index) : undefined;
          if (!thought?.completed) active.context.update({ type: "activity.updated", itemId: thought?.itemId ?? `${id}:thinking:${index}`,
            category: "reasoning", name: "Reasoning", status: "completed", detail: block.thinking });
        } else if (block.type === "tool_use") {
          this.tool(active, block.id, block.name, block.input);
        }
      }
      active.context.update({ type: "message.completed", itemId: id, ...(citations.length && { citations }), ...(message.message.stop_reason === "tool_use" ? {phase:"commentary"} : message.message.stop_reason === "end_turn" ? {phase:"final"} : {}) });
      active.streamed.delete(id);
      active.messageId = undefined;
      active.reasoning.clear();
    } else if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        const tool = active.tools.get(block.tool_use_id);
        if (!tool) continue;
        active.tools.delete(block.tool_use_id);
        active.context.update({ ...tool, status: block.is_error ? "failed" : "completed", output: claudeToolOutput(block.content) });
        if (Array.isArray(block.content)) for (const [index,content] of block.content.entries()) {
          if (content.type === "image" && content.source.type === "base64")
            active.context.update({type:"image.output",itemId:block.tool_use_id+":image:"+index,source:{data:content.source.data,mimeType:content.source.media_type}});
        }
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
        if (!active.hasText) this.delta(active, message.uuid, message.result);
        active.done.resolve({ outcome: "completed" });
      } else {
        const error = message.subtype === "success" ? message.result : message.errors?.join("\n");
        active.done.resolve(failedTurn(error, active.diagnostic));
      }
    }
  }

  private reasoning(active: ActiveTurn, index: number, detail?: string): string | undefined {
    if (!active.messageId) return;
    const existing = active.reasoning.get(index);
    if (existing) return existing.completed ? undefined : existing.itemId;
    const itemId = `${active.messageId}:thinking:${index}`;
    active.reasoning.set(index, { itemId, completed: false });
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
    active.hasText = true;
    active.context.update({ type: "message.delta", itemId, delta });
  }

  private readonly permission: CanUseTool = async (name, input, options) => {
    const active = this.active;
    const request = active && this.owner === active && !options.agentID ? active.context.request : this.config.request;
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
  const message = (error?.trim() || diagnostic?.text.trim() || "Claude Code did not complete the turn.").slice(0, 4000);
  const errorCode = diagnostic?.code === "authentication_failed" ||
    /^not logged in\s*[·.]?\s*please run \/login\.?$/i.test(message) ? "authentication_required" :
    diagnostic?.code === "rate_limit" ? "rate_limit" : undefined;
  return { outcome: "failed", error: message, ...(errorCode ? { errorCode } : {}) };
}

async function* emptyInput(): AsyncGenerator<SDKUserMessage> {}

async function discoverClaudeCommands(
  launch: QueryFactory, executable: string, cwd: string, signal?: AbortSignal,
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
        cwd, pathToClaudeCodeExecutable: executable, abortController: controller,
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
        if (!/^[a-z\d][a-z\d_:-]{0,79}$/i.test(entry.name)) continue;
        if (commands.has(entry.name) && !entry.builtin) continue;
        commands.set(entry.name, {
          id: entry.name, name: entry.name, description: entry.description.slice(0, 400),
          ...(entry.argumentHint ? { argumentHint: entry.argumentHint.slice(0, 160) } : {}),
          ...(entry.name === "compact" ? { requiresSession: true } : {}),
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
  // the published SDKMessage union does not yet include them. Verified against the bundled CLI.
  const frame = message as SDKMessage | CommandLifecycle;
  return frame.type === "command_lifecycle" && typeof frame.command_uuid === "string" ? frame : undefined;
}

function replyTo(message: SDKMessage): readonly string[] | undefined {
  if (message.type !== "result" && message.type !== "assistant" && message.type !== "stream_event") return undefined;
  if ("parent_tool_use_id" in message && message.parent_tool_use_id !== null) return undefined;
  return message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : undefined);
}

function questionsFrom(input: unknown): Question[] {
  if (!Array.isArray(input) || input.length > 16) return [];
  return input.flatMap((question: unknown, index) => {
    if (!question || typeof question !== "object" || !("question" in question) ||
      typeof question.question !== "string") return [];
    const options = "options" in question && Array.isArray(question.options)
      ? question.options.flatMap((option: unknown) => {
        if (!option || typeof option !== "object" || !("label" in option) || typeof option.label !== "string") return [];
        const description = "description" in option && typeof option.description === "string"
          ? option.description.slice(0, 1000) : undefined;
        return [{ id: option.label, label: option.label, description }];
      }).slice(0, 32)
      : [];
    return [{
      id: String(index),
      prompt: question.question.slice(0, 4000),
      header: "header" in question && typeof question.header === "string" ? question.header.slice(0, 1000) : undefined,
      options,
      multiple: "multiSelect" in question && question.multiSelect === true,
      allowOther: true,
    }];
  });
}

async function claudeContent(text: string, files: readonly ResolvedAttachment[] = []): Promise<SDKUserMessage["message"]["content"]> {
  if (!files.length) return text;
  const blocks: Array<{ type: "text"; text: string } |
    { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string }; title: string } |
    { type: "image"; source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } }> = [];
  if (text && !text.startsWith("/")) blocks.push({ type: "text", text });
  for (const file of files) {
    const data = (await readFile(file.path)).toString("base64");
    if (file.mimeType === "application/pdf") blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data }, title: file.name });
    else blocks.push({ type: "image", source: { type: "base64", media_type: file.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data } });
  }
  if (text.startsWith("/")) blocks.push({ type: "text", text });
  return blocks as SDKUserMessage["message"]["content"];
}
