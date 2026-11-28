import { execFile } from "node:child_process";
import { EventEmitter, on } from "node:events";
import { promisify } from "node:util";
import type {
  CanUseTool, Options, Query, SDKMessage, SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Question, TurnOutcome } from "@unimux/protocol";
import { errorMessage } from "../../errors.js";
import type { Provider, ProviderConfig, ProviderSession, ProviderTurn } from "../types.js";
import { claudeExecutable } from "./executable.js";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

const execFileAsync = promisify(execFile);
const APPROVALS = [{ id: "allow", label: "Approve" }, { id: "deny", label: "Decline" }];

type ClaudeQuery = Pick<Query, typeof Symbol.asyncIterator | "interrupt" | "close">;
type QueryFactory = (options: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

interface ActiveTurn {
  context: ProviderTurn;
  done: PromiseWithResolvers<{ outcome: TurnOutcome; error?: string }>;
  messageId?: string;
  streamed: Map<string, Map<number, number>>;
  tools: Map<string, string>;
  hasText: boolean;
}

export function claudeProvider(options: {
  executable?: string;
  loadQuery?: () => Promise<QueryFactory>;
} = {}): Provider {
  const load = options.loadQuery ?? (async () => (await import("@anthropic-ai/claude-agent-sdk")).query);
  return {
    id: "claude",
    name: "Claude Code",
    async probe() {
      try {
        const executable = claudeExecutable(options.executable);
        const { stdout } = await execFileAsync(executable, ["--version"], { timeout: 5000, windowsHide: true });
        return { available: true, detail: stdout.trim() };
      } catch (error) {
        return { available: false, detail: errorMessage(error) };
      }
    },
    async open(config) {
      return new ClaudeSession(config, claudeExecutable(options.executable), await load());
    },
  };
}

class ClaudeSession implements ProviderSession {
  private readonly prompts = new EventEmitter();
  private readonly lifetime = new AbortController();
  private readonly runtimeSafety = new ClaudeRuntimeSafety();
  private active?: ActiveTurn;
  private query?: ClaudeQuery;
  private pump?: Promise<void>;

  constructor(
    private readonly config: ProviderConfig,
    private readonly executable: string,
    private readonly launch: QueryFactory,
  ) {}

  get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  canReleaseIdle(): boolean {
    return !this.active && this.runtimeSafety.canRelease();
  }

  async run(text: string, context: ProviderTurn): Promise<{ outcome: TurnOutcome; error?: string }> {
    if (this.closed) throw new Error("Claude session is closed");
    const active: ActiveTurn = {
      context, done: Promise.withResolvers(), streamed: new Map(), tools: new Map(), hasText: false,
    };
    this.active = active;
    this.runtimeSafety.submitted(text);
    try {
      if (!this.query) this.start();
      const message: SDKUserMessage = {
        type: "user", message: { role: "user", content: text }, parent_tool_use_id: null,
      };
      this.prompts.emit("prompt", message);
      return await active.done.promise;
    } finally {
      this.active = undefined;
    }
  }

  async interrupt(): Promise<void> {
    await this.query?.interrupt();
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
        const active = this.active;
        if (active) this.receive(active, message);
      }
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      const stopped = this.closed;
      this.lifetime.abort();
      query.close();
      this.active?.done.resolve(stopped ? { outcome: "interrupted" } : { outcome: "failed", error: failure });
    }
  }

  private receive(active: ActiveTurn, message: SDKMessage): void {
    if (message.type === "system" && message.subtype === "init") {
      active.context.saveSessionId(message.session_id);
    } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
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
        if (!active.hasText) this.delta(active, message.uuid, message.result);
        active.done.resolve({ outcome: "completed" });
      } else {
        const error = message.subtype === "success" ? message.result : message.errors?.join("\n");
        active.done.resolve({ outcome: "failed", error: error?.slice(0, 4000) || `Claude stopped: ${message.subtype}` });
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
    if (!active || active.context.signal.aborted) return { behavior: "deny", message: "No active turn" };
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
        kind: "approval", title: `Allow ${name}?`, detail: JSON.stringify(input), choices: APPROVALS,
      }, options.signal);
      if ("choice" in response && response.choice === "allow") return { behavior: "allow", updatedInput: input };
    }
    return { behavior: "deny", message: "The user declined or the request was cancelled" };
  };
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
