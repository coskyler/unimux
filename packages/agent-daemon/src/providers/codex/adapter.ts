import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderCommand, Question, TurnResult } from "@unimux/agent-protocol";
import { errorMessage } from "../../errors.js";
import type { Provider, ProviderConfig, ProviderSession, ProviderTurn } from "../types.js";
import type { InitializeParams } from "./generated/InitializeParams.js";
import type { AgentMessageDeltaNotification } from "./generated/v2/AgentMessageDeltaNotification.js";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams.js";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.js";
import type { TurnInterruptParams } from "./generated/v2/TurnInterruptParams.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import { codexUsageEvent, readCodexUsage } from "./usage.js";
import { codexAccount } from "./account.js";
import { CodexRpc } from "./rpc.js";

const execFileAsync = promisify(execFile);
const MAX_APPROVAL_DETAIL_BYTES = 16 * 1024;
const MAX_APPROVAL_ITEMS = 64;
const MAX_EARLY_NOTIFICATIONS = 2048;
const MAX_EARLY_NOTIFICATION_CHARS = 8 * 1024 * 1024;
const MAX_TERMINAL_PAGES = 16;
const APPROVALS = [
  { id: "accept", label: "Approve" },
  { id: "acceptForSession", label: "Approve for this session" },
  { id: "decline", label: "Decline" },
  { id: "cancel", label: "Cancel" },
];

interface ActiveTurn {
  context: ProviderTurn;
  completed: PromiseWithResolvers<TurnResult>;
  compaction?: PromiseWithResolvers<string>;
  started?: Promise<string>;
  remoteId?: string;
  terminal?: true;
  interruption?: Promise<void>;
  messages: Set<string>;
  requests: Map<string | number, AbortController>;
  resolvedRequests: Set<string | number>;
  early: { method: string; params: Record<string, unknown> }[];
  earlyChars: number;
  approvalItems: Map<string, ApprovalItem>;
  commands: Map<string, string | undefined>;
}

type ApprovalItem =
  | { kind: "fileChange"; patch: string }
  | { kind: "commandExecution"; command?: string; cwd?: string };

const COMPACT: ProviderCommand = {
  id: "compact", name: "compact", description: "Reduce the conversation’s context usage.", requiresSession: true,
};

export function codexProvider(
  command = process.env.UNIMUX_CODEX_PATH || "codex",
  args: readonly string[] = ["app-server"],
): Provider {
  return {
    id: "codex",
    name: "Codex",
    readUsage: readCodexUsage,
    ...codexAccount(command, args, initialize),
    async probe() {
      try {
        const { stdout } = await execFileAsync(command, ["--version"], { timeout: 5000, windowsHide: true });
        return { available: true, detail: stdout.trim() };
      } catch {
        return { available: false, detail: "Install Codex or point UNIMUX_CODEX_PATH at its executable" };
      }
    },
    async commands(cwd) {
      const rpc = new CodexRpc(command, cwd, args);
      try {
        await initialize(rpc);
        return [...(await listSkills(rpc, cwd)).map(({ path: _, ...command }) => command), COMPACT];
      } finally {
        await rpc.close();
      }
    },
    async open(config) {
      const rpc = new CodexRpc(command, config.cwd, args);
      try {
        await initialize(rpc);
        const { cwd, model, nativeSessionId } = config;
        const result = nativeSessionId
          ? await rpc.request("thread/resume", { threadId: nativeSessionId, cwd, model, excludeTurns: true } satisfies ThreadResumeParams)
          : await rpc.request("thread/start", { cwd, model } satisfies ThreadStartParams);
        const threadId = record(record(result)?.thread)?.id;
        if (typeof threadId !== "string" || (nativeSessionId && threadId !== nativeSessionId)) {
          throw new Error("Codex App Server did not return the requested thread");
        }
        return new CodexSession(rpc, threadId, cwd, !!nativeSessionId, config.onUsage,
          record(result)?.model as string | undefined, record(result)?.approvalPolicy as TurnStartParams["approvalPolicy"],
          record(result)?.approvalsReviewer as TurnStartParams["approvalsReviewer"]);
      } catch (error) {
        await rpc.close();
        throw error;
      }
    },
  };
}

async function initialize(rpc: CodexRpc) {
  const init: InitializeParams = {
    clientInfo: { name: "unimux", title: "unimux", version: "0.1.0" },
    capabilities: {
      experimentalApi: true,
      requestAttestation: false,
      // Like T3 Code, skip cumulative diffs that the client does not render.
      optOutNotificationMethods: ["turn/diff/updated"],
    },
  };
  const userAgent = record(await rpc.request("initialize", init))?.userAgent;
  rpc.notify("initialized");
  return typeof userAgent === "string" ? userAgent : "";
}

async function listSkills(rpc: CodexRpc, cwd: string): Promise<(ProviderCommand & { path: string })[]> {
  const data = record(await rpc.request("skills/list", { cwds: [cwd] }))?.data;
  const skills = Array.isArray(data) ? record(data[0])?.skills : undefined;
  if (!Array.isArray(skills)) return [];
  const commands = new Map<string, ProviderCommand & { path: string }>();
  for (const value of skills) {
    const skill = record(value);
    if (!skill?.enabled || typeof skill.name !== "string" || typeof skill.path !== "string" ||
        !/^[a-z\d][a-z\d_-]{0,79}$/i.test(skill.name) ||
        ["compact", "help", "login"].includes(skill.name) || commands.has(skill.name)) continue;
    const short = record(skill.interface)?.shortDescription ?? skill.description;
    commands.set(skill.name, {
      id: skill.name, name: skill.name, description: typeof short === "string" ? short.slice(0, 400) : "",
      argumentHint: "[instructions]", path: skill.path,
    });
    if (commands.size >= 299) break;
  }
  return [...commands.values()];
}

class CodexSession implements ProviderSession {
  private active?: ActiveTurn;
  private activityRevision = 0;

  constructor(
    private readonly rpc: CodexRpc,
    private readonly threadId: string,
    private readonly cwd: string,
    private hasConversation: boolean,
    private readonly onUsage: ProviderConfig["onUsage"],
    private readonly initialModel?: string,
    private readonly initialApproval?: TurnStartParams["approvalPolicy"],
    private readonly initialReviewer?: TurnStartParams["approvalsReviewer"],
  ) {
    rpc.onClose((error) => {
      this.active?.compaction?.reject(error);
      this.active?.completed.resolve({ outcome: "failed", error: error.message });
    });
    rpc.onNotification((method, params, frameChars) => this.notify(method, params, frameChars));
    rpc.handle("item/commandExecution/requestApproval", (params, id) => this.approve("commandExecution", params, id));
    rpc.handle("item/fileChange/requestApproval", (params, id) => this.approve("fileChange", params, id));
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

  async commands() {
    return [...(await listSkills(this.rpc, this.cwd)).map(({ path: _, ...command }) => command), COMPACT];
  }

  async runCommand(id: string, args: string, context: ProviderTurn): Promise<TurnResult> {
    if (context.signal.aborted) return { outcome: "interrupted" };
    if (id === COMPACT.id) {
      if (!this.hasConversation || args) return { outcome: "failed", error: "Codex /compact needs an existing chat and takes no arguments." };
      return this.runTurn(context);
    }
    const stopped = Promise.withResolvers<undefined>();
    const cancel = () => stopped.resolve(undefined);
    context.signal.addEventListener("abort", cancel, { once: true });
    let available: Awaited<ReturnType<typeof listSkills>> | undefined;
    try {
      available = await Promise.race([listSkills(this.rpc, this.cwd), stopped.promise]);
    } catch {
      return context.signal.aborted ? { outcome: "interrupted" } :
        { outcome: "failed", error: "Codex could not load the skill list." };
    } finally {
      context.signal.removeEventListener("abort", cancel);
    }
    if (context.signal.aborted) return { outcome: "interrupted" };
    const skill = available?.find((entry) => entry.id === id);
    if (!skill) return { outcome: "failed", error: "This Codex skill is unavailable in this project." };
    const text = args ? `$${skill.name} ${args}` : `$${skill.name}`;
    return this.runTurn(context, [
      { type: "text", text, text_elements: [] },
      { type: "skill", name: skill.name, path: skill.path },
    ]);
  }

  run(text: string, context: ProviderTurn): Promise<TurnResult> {
    return this.runTurn(context, [{ type: "text", text, text_elements: [] }]);
  }

  private async runTurn(context: ProviderTurn, input?: TurnStartParams["input"]): Promise<TurnResult> {
    const active: ActiveTurn = {
      context, completed: Promise.withResolvers(), messages: new Set(), requests: new Map(), resolvedRequests: new Set(),
      approvalItems: new Map(), commands: new Map(), early: [], earlyChars: 0,
    };
    this.active = active;
    let timer: NodeJS.Timeout | undefined;
    const settings = context.settings;
    const model = settings?.model ?? this.initialModel;
    const effort = settings?.effort === "default" ? undefined : settings?.effort;
    const start = input ? this.rpc.request("turn/start", {
      threadId: this.threadId, input, model, effort,
      serviceTier: settings?.speed === "normal" ? "default" : settings?.speed,
      approvalPolicy: settings?.permissions === "autoReview" ? "on-request" :
        settings?.permissions === "askUntrusted" ? "untrusted" : this.initialApproval,
      approvalsReviewer: settings?.permissions === "autoReview" ? "auto_review" :
        settings?.permissions === "askUntrusted" ? "user" : this.initialReviewer ?? "user",
      collaborationMode: settings?.agentMode && model ? {
        mode: settings.agentMode === "plan" ? "plan" : "default",
        settings: { model, reasoning_effort: effort ?? null, developer_instructions: null },
      } : undefined,
    }).then((value) =>
      record(record(value)?.turn)?.id) : (() => {
        const compaction = active.compaction = Promise.withResolvers<string>();
        timer = setTimeout(() => compaction.reject(new Error("Codex did not identify its compaction turn")), 15000);
        // The compaction RPC acknowledges without a turn ID. Use the native compaction item to identify it.
        return Promise.all([this.rpc.request("thread/compact/start", { threadId: this.threadId }), compaction.promise])
          .then(([, id]) => id);
      })();
    const started = start.then((id) => {
      if (typeof id !== "string") throw new Error("Codex App Server did not return a turn ID");
      active.remoteId = id;
      this.hasConversation = true;
      active.context.saveSessionId(this.threadId);
      for (const { method, params } of active.early) this.route(active, method, params);
      active.early = [];
      return id;
    });
    active.started = started;
    try {
      await started;
      const result = await active.completed.promise;
      // An interrupted turn event settles model work, but owned terminals can still be alive.
      await active.interruption;
      return result;
    } finally {
      clearTimeout(timer);
      this.active = undefined;
      for (const controller of active.requests.values()) controller.abort();
    }
  }

  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active) return;
    await (active.interruption ??= this.interruptTurn(active));
  }

  private async interruptTurn(active: ActiveTurn): Promise<void> {
    const turnId = await active.started;
    if (!turnId || this.active !== active) return;
    const params: TurnInterruptParams = { threadId: this.threadId, turnId };
    await this.rpc.request("turn/interrupt", params);
    await active.completed.promise;
    if (!this.closed && active.commands.size) await this.stopTurnCommands(active);
  }

  private async stopTurnCommands(active: ActiveTurn): Promise<void> {
    // Like Paseo, keep ownership by item and terminate individual processes.
    // Older servers may omit processId from the item while listing it in the inventory.
    const processes = new Set<string>();
    const unresolved = new Set<string>();
    for (const [itemId, processId] of active.commands) {
      if (processId) processes.add(processId);
      else unresolved.add(itemId);
    }
    if (unresolved.size) {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_TERMINAL_PAGES; page++) {
        const result = record(await this.rpc.request("thread/backgroundTerminals/list", {
          threadId: this.threadId, cursor, limit: 64,
        }));
        if (!result || !Array.isArray(result.data) ||
          (result.nextCursor !== null && typeof result.nextCursor !== "string")) {
          throw new Error("Codex did not return its background terminal inventory");
        }
        for (const entry of result.data) {
          const terminal = record(entry);
          if (typeof terminal?.itemId !== "string" || !unresolved.has(terminal.itemId)) continue;
          if (typeof terminal.processId !== "string" || !terminal.processId) {
            throw new Error("Codex did not identify an interrupted terminal");
          }
          processes.add(terminal.processId);
        }
        cursor = result.nextCursor;
        if (cursor === null) break;
      }
      if (cursor !== null) throw new Error("Codex terminal inventory exceeded the cleanup limit");
    }
    await Promise.all([...processes].map(async (processId) => {
      const result = record(await this.rpc.request("thread/backgroundTerminals/terminate", { threadId: this.threadId, processId }));
      if (typeof result?.terminated !== "boolean") throw new Error("Codex did not confirm terminal cleanup");
    }));
  }

  close(): Promise<void> {
    return this.rpc.close();
  }

  private notify(method: string, payload: unknown, frameChars: number): void {
    if (method === "account/rateLimits/updated") {
      this.onUsage?.(codexUsageEvent(payload));
      return;
    }
    if (method === "thread/status/changed" || method === "thread/started" || method === "thread/closed" ||
        method.startsWith("turn/") || method.startsWith("item/") || method.startsWith("thread/goal/")) {
      this.activityRevision++;
    }
    const active = this.active;
    const params = record(payload);
    if (!active || !params || params.threadId !== this.threadId) return;
    if (!routedNotifications.has(method)) return;
    // turn/start is the authority. A notification for a previous or autonomous
    // turn may arrive before its response, even in the same pipe read.
    if (!active.remoteId) {
      if (active.compaction && (method === "item/started" || method === "item/completed") &&
          record(params.item)?.type === "contextCompaction" && typeof params.turnId === "string") {
        active.compaction.resolve(params.turnId);
      }
      active.earlyChars += frameChars;
      if (active.early.length >= MAX_EARLY_NOTIFICATIONS || active.earlyChars > MAX_EARLY_NOTIFICATION_CHARS) {
        throw new Error("Codex exceeded the notification buffer before confirming the turn");
      }
      active.early.push({ method, params });
      return;
    }
    this.route(active, method, params);
  }

  private route(active: ActiveTurn, method: string, params: Record<string, unknown>): void {
    if (method === "serverRequest/resolved" &&
      (typeof params.requestId === "number" || typeof params.requestId === "string")) {
      const request = active.requests.get(params.requestId);
      if (request) request.abort();
      else if (active.resolvedRequests.size < MAX_EARLY_NOTIFICATIONS) active.resolvedRequests.add(params.requestId);
      return;
    }
    const turn = record(params.turn);
    const eventTurn = turn?.id ?? params.turnId;
    if (eventTurn !== active.remoteId || active.terminal) return;
    if (method === "turn/completed" && turn) {
      active.terminal = true;
      const status = turn.status;
      const error = record(turn.error)?.message;
      if (status === "completed" && active.compaction) {
        const itemId = `compaction:${active.remoteId}`;
        active.context.update({ type: "message.delta", itemId, delta: "Conversation context compacted." });
        active.context.update({ type: "message.completed", itemId });
      }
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
    if ((item.type === "agentMessage" || item.type === "plan") && complete) {
      if (!active.messages.has(itemId) && typeof item.text === "string") this.delta(active, { itemId, delta: item.text });
      active.context.update({ type: "message.completed", itemId });
      active.messages.delete(itemId);
      return;
    }
    const tool = typeof item.type === "string" && Object.hasOwn(toolNames, item.type) && toolNames[item.type];
    if (!tool) return;
    if (item.type === "commandExecution") {
      if (complete && (item.status === "completed" || item.status === "declined")) active.commands.delete(itemId);
      else active.commands.set(itemId, nonempty(item.processId) ?? active.commands.get(itemId));
    }
    if (complete) active.approvalItems.delete(itemId);
    else this.rememberApprovalItem(active, itemId, item);
    const status = !complete ? "running" : item.status === "failed" || item.status === "declined" ||
      (typeof item.exitCode === "number" && item.exitCode !== 0) ? "failed" : "completed";
    const paths = item.type === "fileChange" && Array.isArray(item.changes)
      ? item.changes.map((change: unknown) => record(change)?.path)
        .filter((path): path is string => typeof path === "string").join("\n")
      : undefined;
    const detail = [item.command, item.query, item.tool, item.name, paths].find((value): value is string => typeof value === "string");
    active.context.update({ type: "tool.updated", itemId, name: tool, status, detail: detail?.slice(0, 4000) });
  }

  private rememberApprovalItem(active: ActiveTurn, id: string, item: Record<string, unknown>): void {
    let approval: ApprovalItem | undefined;
    if (item.type === "fileChange" && Array.isArray(item.changes) && item.changes.length &&
      item.changes.every((change: unknown) => {
        const value = record(change);
        return typeof value?.path === "string" && typeof record(value.kind)?.type === "string" && typeof value.diff === "string";
      })) {
      const patch = JSON.stringify(item.changes, null, 2);
      if (Buffer.byteLength(patch) <= MAX_APPROVAL_DETAIL_BYTES) approval = { kind: "fileChange", patch };
    } else if (item.type === "commandExecution") {
      const command = nonempty(item.command);
      const cwd = nonempty(item.cwd);
      if (Buffer.byteLength(command ?? "") + Buffer.byteLength(cwd ?? "") <= MAX_APPROVAL_DETAIL_BYTES) {
        approval = { kind: "commandExecution", command, cwd };
      }
    }
    active.approvalItems.delete(id);
    if (!approval) return;
    if (active.approvalItems.size >= MAX_APPROVAL_ITEMS) {
      const oldest = active.approvalItems.keys().next().value;
      if (oldest !== undefined) active.approvalItems.delete(oldest);
    }
    active.approvalItems.set(id, approval);
  }

  private async approve(kind: ApprovalItem["kind"], input: unknown, id: string | number | null) {
    const params = record(input);
    const active = await this.requestTurn(params);
    if (!active || !params || id === null || typeof params.itemId !== "string") return { decision: "cancel" };
    const item = active.approvalItems.get(params.itemId);
    const approval = approvalDescription(kind, params, item);
    if (!approval || Buffer.byteLength(approval.detail) > MAX_APPROVAL_DETAIL_BYTES) return { decision: "cancel" };
    const offered = params.availableDecisions;
    const choices = Array.isArray(offered) ? APPROVALS.filter((choice) => offered.includes(choice.id)) : APPROVALS;
    if (!choices.some(({ id }) => id === "accept" || id === "acceptForSession")) return { decision: "cancel" };
    const response = await this.request(active, id, { kind: "approval", ...approval, itemId: params.itemId, choices });
    return { decision: "choice" in response ? response.choice : "cancel" };
  }

  private async permissions(input: unknown, id: string | number | null) {
    const params = record(input);
    const active = await this.requestTurn(params);
    const permissions = record(params?.permissions);
    const denied = { permissions: {}, scope: "turn" };
    if (!active || !permissions || id === null) return denied;
    const detail = JSON.stringify(permissions);
    if (Buffer.byteLength(detail) > MAX_APPROVAL_DETAIL_BYTES) return denied;
    const response = await this.request(active, id, {
      kind: "approval",
      title: "Grant additional Codex permissions for this turn?",
      detail,
      itemId: nonempty(params?.itemId),
      choices: [{ id: "accept", label: "Grant for this turn" }, { id: "decline", label: "Decline" }],
    });
    return "choice" in response && response.choice === "accept" ? { permissions, scope: "turn" } : denied;
  }

  private async question(input: unknown, id: string | number | null) {
    const params = record(input);
    const active = await this.requestTurn(params);
    if (!active || id === null || !Array.isArray(params?.questions)) return { answers: {} };
    const questions = params.questions.flatMap(codexQuestion).slice(0, 16);
    if (!questions.length) return { answers: {} };
    const response = await this.request(active, id, { kind: "question", questions });
    const answers = "answers" in response
      ? Object.fromEntries(Object.entries(response.answers).map(([key, values]) => [key, { answers: values }]))
      : {};
    return { answers };
  }

  private async requestTurn(params: Record<string, unknown> | undefined): Promise<ActiveTurn | undefined> {
    this.activityRevision++;
    const active = this.active;
    if (!active || params?.threadId !== this.threadId) return undefined;
    const id = await active.started?.catch(() => undefined);
    if (id && params.turnId === id && this.active === active && !active.terminal) return active;
    return undefined;
  }

  private async request(active: ActiveTurn, id: string | number, ...[interaction]: Parameters<ProviderTurn["request"]>) {
    if (active.resolvedRequests.delete(id) || active.terminal) return { cancel: true } as const;
    const controller = new AbortController();
    active.requests.set(id, controller);
    try {
      return await active.context.request(interaction, controller.signal);
    } finally {
      active.requests.delete(id);
    }
  }
}

const routedNotifications = new Set([
  "turn/completed", "item/agentMessage/delta", "item/started", "item/completed", "serverRequest/resolved",
]);

function approvalDescription(kind: ApprovalItem["kind"], params: Record<string, unknown>, item?: ApprovalItem) {
  const reason = nonempty(params.reason);
  if (kind === "fileChange") {
    if (item?.kind !== "fileChange") return undefined;
    const grantRoot = nonempty(params.grantRoot);
    return {
      title: "Apply file changes",
      detail: [item.patch, grantRoot && `Write access root: ${grantRoot}`, reason].filter(Boolean).join("\n"),
    };
  }

  // Callback approvals can target a subcommand or write to a terminal that
  // happens to share an item ID. The enclosing command does not describe them.
  if (params.kind != null && params.kind !== "command" && params.kind !== "humanCommand") return undefined;
  const enclosing = params.approvalId == null && params.kind !== "humanCommand" &&
    item?.kind === "commandExecution" ? item : undefined;
  const command = nonempty(params.command) ?? enclosing?.command;
  const cwd = nonempty(params.cwd) ?? enclosing?.cwd;
  const environment = nonempty(params.environmentId);
  const environmentDetail = environment && `Environment: ${environment}`;
  const additional = params.additionalPermissions;
  if (additional != null && !record(additional)) return undefined;
  const permissions = additional != null ? `Additional permissions: ${JSON.stringify(additional)}` : undefined;
  const network = record(params.networkApprovalContext);
  if (params.networkApprovalContext != null) {
    const host = nonempty(network?.host);
    const protocol = nonempty(network?.protocol);
    if (!host || !protocol) return undefined;
    return {
      title: "Allow network access",
      detail: [`Destination: ${protocol} ${host}${typeof network?.port === "number" ? `:${network.port}` : ""}`,
        environmentDetail, permissions, reason].filter(Boolean).join("\n"),
    };
  }
  if (!command || !cwd) return undefined;
  return {
    title: "Run command",
    detail: [command, `Working directory: ${cwd}`, environmentDetail, permissions, reason].filter(Boolean).join("\n"),
  };
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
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
