import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter, on } from "node:events";
import { promisify } from "node:util";
import type {
  EffortLevel, CanUseTool, Options, Query, SDKMessage, SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ChatSettings, ProviderDetails, ProviderCommand, Question, TurnResult } from "@unimux/agent-protocol";
import { errorMessage } from "../../errors.js";
import type { Provider, ProviderConfig, ProviderSession, ProviderTurn } from "../types.js";
import { claudeUsageEvent, readClaudeUsage } from "./usage.js";
import { claudeAuth } from "./auth.js";
import { claudeExecutable } from "./executable.js";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

const execFileAsync = promisify(execFile);
const APPROVALS = [{ id: "allow", label: "Approve" }, { id: "deny", label: "Decline" }];
const CORRELATION_GRACE_MS = 5000;
const CHAT_BUILTINS = new Set(["compact", "context", "usage"]);

type ClaudeQuery = Pick<Query, typeof Symbol.asyncIterator | "interrupt" | "close"> & {
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  supportedCommands?: Query["supportedCommands"];
} & Partial<Pick<Query, "applyFlagSettings" | "setPermissionMode" | "supportedModels">>;
type QueryFactory = (options: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

interface ActiveTurn {
  context: ProviderTurn;
  done: PromiseWithResolvers<TurnResult>;
  prompt: SDKUserMessage & { uuid: string; message: { role: "user"; content: string } };
  prepared?: true;
  submitted: boolean;
  acknowledged?: boolean;
  correlationTimer?: NodeJS.Timeout;
  messageId?: string;
  streamed: Map<string, Map<number, number>>;
  tools: Map<string, string>;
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
      context, done: Promise.withResolvers(), streamed: new Map(), tools: new Map(), hasText: false,
      submitted: false,
      prompt: {
        type: "user", uuid: randomUUID(), message: { role: "user", content: text }, parent_tool_use_id: null,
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
    if (!active.submitted) {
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
    this.runtimeSafety.submitted(active.prompt.message.content);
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
      if (active?.prompt.uuid !== lifecycle.command_uuid) return;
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
    if (active && promptIds?.includes(active.prompt.uuid)) this.claim(active);

    if (message.type === "result") {
      const owned = active && this.owner === active;
      if (owned && promptIds && !promptIds.includes(active.prompt.uuid)) return;
      this.owner = undefined;
      this.mainTurnInFlight = false;
      if (!active) return;
      if (owned) this.receive(active, message);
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
    } else if (active && this.owner === active && (!promptIds || promptIds.includes(active.prompt.uuid))) {
      this.receive(active, message);
    }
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
      if (event.type === "message_start") active.messageId = event.message.id;
      if (event.type === "content_block_delta" && event.delta.type === "text_delta" && active.messageId) {
        const itemId = active.messageId;
        const blocks = active.streamed.get(itemId) ?? new Map<number, number>();
        blocks.set(event.index, (blocks.get(event.index) ?? 0) + event.delta.text.length);
        active.streamed.set(itemId, blocks);
        this.delta(active, itemId, event.delta.text);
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
      for (const [index, block] of content.entries()) {
        if (block.type === "text") {
          this.delta(active, id, block.text.slice(blocks?.get(index) ?? 0));
        } else if (block.type === "tool_use") {
          active.tools.set(block.id, block.name);
          active.context.update({ type: "tool.updated", itemId: block.id, name: block.name, status: "running",
            detail: preview(block.input) });
        }
      }
      active.context.update({ type: "message.completed", itemId: id });
      active.streamed.delete(id);
      active.messageId = undefined;
    } else if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue;
        const name = active.tools.get(block.tool_use_id);
        if (!name) continue;
        active.tools.delete(block.tool_use_id);
        active.context.update({ type: "tool.updated", itemId: block.tool_use_id, name,
          status: block.is_error ? "failed" : "completed" });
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

  private delta(active: ActiveTurn, itemId: string, delta: string): void {
    if (!delta) return;
    active.hasText = true;
    active.context.update({ type: "message.delta", itemId, delta });
  }

  private readonly permission: CanUseTool = async (name, input, options) => {
    const active = this.active;
    if (!active || this.owner !== active || active.context.signal.aborted) {
      return { behavior: "deny", message: "No matching foreground turn" };
    }
    if (name === "AskUserQuestion") {
      const questions = questionsFrom(input.questions);
      if (!questions.length) return { behavior: "deny", message: "Unsupported question format" };
      const response = await active.context.request({ kind: "question", questions }, options.signal);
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
      const response = await active.context.request({
        kind: "approval", title: `Allow ${name}?`, detail: JSON.stringify(input),
        itemId: options.toolUseID, choices: APPROVALS,
      }, options.signal);
      if ("choice" in response && response.choice === "allow") return { behavior: "allow", updatedInput: input };
    }
    return { behavior: "deny", message: "The user declined or the request was cancelled" };
  };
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
      // Claude lists terminal-only operations too. Expose the built-ins we can run in a pane.
      for (const entry of entries) {
        if (!/^[a-z\d][a-z\d_:-]{0,79}$/i.test(entry.name) ||
            (entry.builtin && !CHAT_BUILTINS.has(entry.name)) || ["login", "logout", "help"].includes(entry.name)) continue;
        if (commands.has(entry.name) && !entry.builtin) continue;
        commands.set(entry.name, {
          id: entry.name, name: entry.name, description: entry.description.slice(0, 400),
          ...(entry.argumentHint ? { argumentHint: entry.argumentHint.slice(0, 160) } : {}),
          ...(entry.name === "compact" ? { requiresSession: true } : {}),
        });
      }
      return [...commands.values()].slice(0, 300);
    }).then(resolve, reject).finally(() => deadline.removeEventListener("abort", stop));
  });
}

interface CommandLifecycle {
  type: "command_lifecycle";
  command_uuid: string;
  state: "queued" | "started" | "completed" | "cancelled";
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

function preview(input: unknown): string | undefined {
  return JSON.stringify(input)?.slice(0, 4000);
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
