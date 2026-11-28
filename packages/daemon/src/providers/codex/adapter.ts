import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Question, TurnOutcome } from "@unimux/protocol";
import { errorMessage } from "../../errors.js";
import type { Provider, ProviderSession, ProviderTurn } from "../types.js";
import type { InitializeParams } from "./generated/InitializeParams.js";
import type { AgentMessageDeltaNotification } from "./generated/v2/AgentMessageDeltaNotification.js";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams.js";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.js";
import type { TurnInterruptParams } from "./generated/v2/TurnInterruptParams.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import { CodexRpc } from "./rpc.js";

const execFileAsync = promisify(execFile);
const APPROVALS = [
  { id: "accept", label: "Approve" },
  { id: "acceptForSession", label: "Approve for this session" },
  { id: "decline", label: "Decline" },
  { id: "cancel", label: "Cancel" },
];

interface ActiveTurn {
  context: ProviderTurn;
  completed: PromiseWithResolvers<{ outcome: TurnOutcome; error?: string }>;
  started?: Promise<string>;
  remoteId?: string;
  messages: Set<string>;
  requests: Map<string | number, AbortController>;
}

export function codexProvider(
  command = process.env.UNIMUX_CODEX_PATH || "codex",
  args: readonly string[] = ["app-server"],
): Provider {
  return {
    id: "codex",
    name: "Codex",
    async probe() {
      try {
        const { stdout } = await execFileAsync(command, ["--version"], { timeout: 5000, windowsHide: true });
        return { available: true, detail: stdout.trim() };
      } catch {
        return { available: false, detail: "Install Codex or point UNIMUX_CODEX_PATH at its executable" };
      }
    },
    async open(config) {
      const rpc = new CodexRpc(command, config.cwd, args);
      try {
        const init: InitializeParams = {
          clientInfo: { name: "unimux", title: "unimux", version: "0.1.0" },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            // Like T3 Code, skip cumulative diffs that the client does not render.
            optOutNotificationMethods: ["turn/diff/updated"],
          },
        };
        await rpc.request("initialize", init);
        rpc.notify("initialized");
        const { cwd, model, nativeSessionId } = config;
        const result = nativeSessionId
          ? await rpc.request("thread/resume", { threadId: nativeSessionId, cwd, model, excludeTurns: true } satisfies ThreadResumeParams)
          : await rpc.request("thread/start", { cwd, model } satisfies ThreadStartParams);
        const threadId = record(record(result)?.thread)?.id;
        if (typeof threadId !== "string" || (nativeSessionId && threadId !== nativeSessionId)) {
          throw new Error("Codex App Server did not return the requested thread");
        }
        return new CodexSession(rpc, threadId);
      } catch (error) {
        await rpc.close();
        throw error;
      }
    },
  };
}

class CodexSession implements ProviderSession {
  private active?: ActiveTurn;
  private activityRevision = 0;

  constructor(private readonly rpc: CodexRpc, private readonly threadId: string) {
    rpc.onClose((error) => this.active?.completed.resolve({ outcome: "failed", error: error.message }));
    rpc.onNotification((method, params) => this.notify(method, params));
    rpc.handle("item/commandExecution/requestApproval", (params, id) => this.approve("Run command", params, id));
    rpc.handle("item/fileChange/requestApproval", (params, id) => this.approve("Apply file changes", params, id));
    rpc.handle("item/tool/requestUserInput", (params, id) => this.question(params, id));
    rpc.handle("item/permissions/requestApproval", (params, id) => this.permissions(params, id));
    rpc.handle("mcpServer/elicitation/request", () => ({ action: "cancel", content: null, _meta: null }));
  }

  get closed(): boolean {
    return this.rpc.closed;
  }

  async canReleaseIdle(): Promise<boolean> {
    if (this.active || this.closed) return false;
    const revision = this.activityRevision;
    // Paseo inspects all loaded threads, since subagents own their own terminals.
    // Treat unsupported, incomplete, or malformed inventories as a veto.
    const loaded = record(await this.rpc.request("thread/loaded/list", { limit: 16 }));
    if (!loaded || loaded.nextCursor !== null || !Array.isArray(loaded.data) ||
      !loaded.data.every((id): id is string => typeof id === "string")) return false;
    const stillIdle = () => !this.active && !this.closed && this.activityRevision === revision;
    for (const threadId of new Set([this.threadId, ...loaded.data])) {
      if (!stillIdle()) return false;
      const details = record(await this.rpc.request("thread/read", { threadId, includeTurns: false }));
      const status = record(record(details?.thread)?.status)?.type;
      if (status !== "idle" || !stillIdle()) return false;
      const terminals = record(await this.rpc.request("thread/backgroundTerminals/list", { threadId, limit: 1 }));
      if (!terminals || terminals.nextCursor !== null || !Array.isArray(terminals.data) || terminals.data.length) return false;
    }
    if (!stillIdle()) return false;
    const goal = record(await this.rpc.request("thread/goal/get", { threadId: this.threadId }))?.goal;
    const goalStatus = record(goal)?.status;
    return stillIdle() && (goal === null || goalStatus === "paused" || goalStatus === "complete");
  }

  async run(text: string, context: ProviderTurn): Promise<{ outcome: TurnOutcome; error?: string }> {
    const active: ActiveTurn = {
      context, completed: Promise.withResolvers(), messages: new Set(), requests: new Map(),
    };
    this.active = active;
    const params: TurnStartParams = { threadId: this.threadId, input: [{ type: "text", text, text_elements: [] }] };
    const started = this.rpc.request("turn/start", params).then((value) => {
      const id = record(record(value)?.turn)?.id;
      if (typeof id !== "string") throw new Error("Codex App Server did not return a turn ID");
      this.bindTurn(active, id);
      return id;
    });
    active.started = started;
    try {
      await started;
      return await active.completed.promise;
    } finally {
      this.active = undefined;
      for (const controller of active.requests.values()) controller.abort();
    }
  }

  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active) return;
    const turnId = active.remoteId ?? await active.started;
    if (!turnId || this.active !== active) return;
    const params: TurnInterruptParams = { threadId: this.threadId, turnId };
    await this.rpc.request("turn/interrupt", params);
  }

  close(): Promise<void> {
    return this.rpc.close();
  }

  private bindTurn(active: ActiveTurn, id: string): void {
    if (active.remoteId && active.remoteId !== id) throw new Error("Unexpected Codex turn ID");
    active.remoteId = id;
    active.context.saveSessionId(this.threadId);
  }

  private notify(method: string, payload: unknown): void {
    if (method === "thread/status/changed" || method === "thread/started" || method === "thread/closed" ||
        method.startsWith("turn/") || method.startsWith("item/") || method.startsWith("thread/goal/")) {
      this.activityRevision++;
    }
    const active = this.active;
    const params = record(payload);
    if (!active || !params || params.threadId !== this.threadId) return;
    if (method === "serverRequest/resolved" &&
      (typeof params.requestId === "number" || typeof params.requestId === "string")) {
      active.requests.get(params.requestId)?.abort();
      return;
    }
    const turn = record(params.turn);
    const eventTurn = turn?.id ?? params.turnId;
    if (active.remoteId && eventTurn !== active.remoteId) return;
    if (method === "turn/started" && typeof turn?.id === "string") {
      this.bindTurn(active, turn.id);
    } else if (method === "turn/completed" && turn) {
      const status = turn.status;
      const error = record(turn.error)?.message;
      active.completed.resolve({
        outcome: status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed",
        ...(status !== "completed" && status !== "interrupted" ? {
          error: typeof error === "string" ? error.slice(0, 4000) : "Codex did not complete the turn",
        } : {}),
      });
    } else if (method === "item/agentMessage/delta") {
      this.delta(active, params);
    } else if (method === "item/started" || method === "item/completed") {
      this.item(active, record(params.item), method === "item/completed");
    }
  }

  private delta(active: ActiveTurn, params: Partial<AgentMessageDeltaNotification>): void {
    const { itemId, delta } = params;
    if (typeof itemId !== "string" || typeof delta !== "string" || !delta) return;
    active.messages.add(itemId);
    active.context.update({ type: "message.delta", itemId, delta });
  }

  private item(active: ActiveTurn, item: Record<string, unknown> | undefined, complete: boolean): void {
    if (!item || typeof item.id !== "string") return;
    const itemId = item.id;
    if (item.type === "agentMessage" && complete) {
      if (!active.messages.has(itemId) && typeof item.text === "string") this.delta(active, { itemId, delta: item.text });
      active.context.update({ type: "message.completed", itemId });
      active.messages.delete(itemId);
      return;
    }
    const tool = typeof item.type === "string" && Object.hasOwn(toolNames, item.type) && toolNames[item.type];
    if (!tool) return;
    const status = !complete ? "running" : item.status === "failed" || item.status === "declined" ||
      (typeof item.exitCode === "number" && item.exitCode !== 0) ? "failed" : "completed";
    const paths = item.type === "fileChange" && Array.isArray(item.changes)
      ? item.changes.map((change: unknown) => record(change)?.path)
        .filter((path): path is string => typeof path === "string").join("\n")
      : undefined;
    const detail = [item.command, item.query, item.tool, item.name, paths].find((value): value is string => typeof value === "string");
    active.context.update({ type: "tool.updated", itemId, name: tool, status, detail: detail?.slice(0, 4000) });
  }

  private async approve(title: string, input: unknown, id: string | number | null) {
    const params = record(input);
    const active = this.requestTurn(params);
    if (!active || id === null) return { decision: "cancel" };
    const detail = [params?.command, params?.reason, params?.grantRoot]
      .filter((value) => typeof value === "string").join("\n");
    if (Buffer.byteLength(detail) > 16 * 1024) return { decision: "cancel" };
    const offered = params?.availableDecisions;
    const choices = Array.isArray(offered) ? APPROVALS.filter((choice) => offered.includes(choice.id)) : APPROVALS;
    const response = await this.request(active, id, { kind: "approval", title, detail, choices });
    return { decision: "choice" in response ? response.choice : "cancel" };
  }

  private async permissions(input: unknown, id: string | number | null) {
    const params = record(input);
    const active = this.requestTurn(params);
    const permissions = record(params?.permissions);
    const denied = { permissions: {}, scope: "turn" };
    if (!active || !permissions || id === null) return denied;
    const detail = JSON.stringify(permissions);
    if (Buffer.byteLength(detail) > 16 * 1024) return denied;
    const response = await this.request(active, id, {
      kind: "approval",
      title: "Grant additional Codex permissions for this turn?",
      detail,
      choices: [{ id: "accept", label: "Grant for this turn" }, { id: "decline", label: "Decline" }],
    });
    return "choice" in response && response.choice === "accept" ? { permissions, scope: "turn" } : denied;
  }

  private async question(input: unknown, id: string | number | null) {
    const params = record(input);
    const active = this.requestTurn(params);
    if (!active || id === null || !Array.isArray(params?.questions)) return { answers: {} };
    const questions = params.questions.flatMap(codexQuestion).slice(0, 16);
    if (!questions.length) return { answers: {} };
    const response = await this.request(active, id, { kind: "question", questions });
    const answers = "answers" in response
      ? Object.fromEntries(Object.entries(response.answers).map(([key, values]) => [key, { answers: values }]))
      : {};
    return { answers };
  }

  private requestTurn(params: Record<string, unknown> | undefined): ActiveTurn | undefined {
    this.activityRevision++;
    const active = this.active;
    if (params?.threadId === this.threadId && (!active?.remoteId || params.turnId === active.remoteId)) return active;
    return undefined;
  }

  private async request(active: ActiveTurn, id: string | number, ...[interaction]: Parameters<ProviderTurn["request"]>) {
    const controller = new AbortController();
    active.requests.set(id, controller);
    try {
      return await active.context.request(interaction, controller.signal);
    } finally {
      active.requests.delete(id);
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function codexQuestion(value: unknown): Question[] {
  const item = record(value);
  if (!item || typeof item.id !== "string" || typeof item.question !== "string") return [];
  const options = Array.isArray(item.options) ? item.options.flatMap((value: unknown) => {
    const option = record(value);
    if (typeof option?.label !== "string") return [];
    return [{ id: option.label, label: option.label, description: typeof option.description === "string"
      ? option.description.slice(0, 1000) : undefined }];
  }).slice(0, 32) : undefined;
  return [{
    id: item.id, prompt: item.question.slice(0, 4000),
    header: typeof item.header === "string" ? item.header.slice(0, 1000) : undefined,
    options, allowOther: item.isOther === true, secret: item.isSecret === true,
  }];
}

const toolNames: Record<string, string> = {
  commandExecution: "Command",
  fileChange: "File change",
  mcpToolCall: "MCP tool",
  dynamicToolCall: "Tool",
  collabAgentToolCall: "Agent",
  webSearch: "Web search",
};
