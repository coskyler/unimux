import { codexTitle } from "./title.js";
import { codexLaunch } from "./executable.js";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { JSONRPCErrorException } from "json-rpc-2.0";
import { contextWindow, type ContextWindow } from "@unimux/daemon-protocol";
import { codexInput, defaultInputs } from "./inputs.js";
import { commandAction } from "../commands.js";
import { SteeringRejected, type SteeringInput } from "../types.js";
import { codexApprovalChoices, codexApprovalDescription, codexApprovalItem, type ApprovalItem } from "./approval.js";
import { codexElicitation } from "./elicitation.js";
import { codexActivity, codexImageData, codexPlan } from "./activity.js";
import type { ChatSettings, OptionSelections, Interaction, InteractionResponse, ProviderCommand, Question, TurnResult } from "@unimux/daemon-protocol";
import { errorMessage } from "../../../../errors.js";
import type { LoginContext, ProviderDefinition, Provider, ProviderConfig, ProviderSession, ProviderTurn, TitleRequest } from "../types.js";
import type { InitializeParams } from "./generated/InitializeParams.js";
import type { AgentMessageDeltaNotification } from "./generated/v2/AgentMessageDeltaNotification.js";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams.js";
import type { ThreadStartParams } from "./generated/v2/ThreadStartParams.js";
import type { TurnInterruptParams } from "./generated/v2/TurnInterruptParams.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";
import { codexUsageEvent, codexUsageSnapshot } from "./usage.js";
import { loginEnvironment } from "../environment.js";
import { codexAccount, verifyCodexLogin } from "./account.js";
import { codexPages } from "./pages.js";
import { CodexConnections } from "./connections.js";
import { CodexRpc } from "./rpc.js";
import { CodexBackgroundWork } from "./background.js";
import { codexPermissionBaseline, CodexPermissions, profileChoiceId } from "./permissions.js";

const execFileAsync = promisify(execFile);

interface ActiveTurn {
  context: ProviderTurn;
  completed: PromiseWithResolvers<TurnResult>;
  compaction?: PromiseWithResolvers<string>;
  started?: Promise<string>;
  remoteId?: string;
  terminal?: true;
  interruption?: Promise<void>;
  messages: Set<string>;
  answer?: { id: string; final: boolean; retry?: true };
  messageMetadata: Map<string, ReturnType<typeof messageMetadata>>;
  activityIds: Set<string>;
  steers: Map<string, SteeringInput["report"]>;
  early: { method: string; params: Record<string, unknown> }[];
  approvalItems: Map<string, ApprovalItem>;
  commands: Map<string, string | undefined>;
}


function codexTurn(context: ProviderTurn): ActiveTurn {
  return {
    context, completed: Promise.withResolvers(), messages: new Set(), messageMetadata: new Map(), activityIds: new Set(), steers: new Map(),
    approvalItems: new Map(), commands: new Map(), early: [],
  };
}

const USAGE: ProviderCommand = { kind: "native", id: "native:usage", name: "usage", description: "Show current account usage limits." };
const COMPACT: ProviderCommand = {
  kind: "native", id: "native:compact", name: "compact", description: "Reduce the conversation’s context usage.", requiresSession: true,
};


export const codexDefinition: ProviderDefinition = {
  id: "codex", name: "Codex",
  createLogin: context => codexProvider(undefined, undefined, context),
};

export function codexProvider(
  command = process.env.UNIMUX_CODEX_PATH || "codex",
  args: readonly string[] = ["app-server"],
  context?: LoginContext,
): Provider {
  const env = loginEnvironment(context, { CODEX_HOME: context?.directory });
  const launchArgs = context?.directory ? [...args, "-c", 'cli_auth_credentials_store="file"', "-c", 'model_provider="openai"'] : args;
  const connect = (cwd: string, shellEnv?: Record<string,string>) =>
    new CodexRpc(command, cwd, launchArgs, { ...env, ...shellEnv });
  return {
    id: "codex",
    name: "Codex",
    accountCommands: [USAGE.id],
    commandActions: [commandAction("freshChat"), commandAction("login"),
      commandAction("model"), commandAction("connections")],
    capabilities: { steer: true, attachments: defaultInputs },
    ...codexAccount(connect, initialize, env, context),
    ...(context && { titles: { defaultModel: "gpt-6-luna",
      generate: (request: TitleRequest) => generateCodexTitle(request, connect(request.cwd), env, context) } }),
    async probe() {
      try {
        const launch = codexLaunch(command, ["--version"]);
        const { stdout } = await execFileAsync(launch.command, launch.args, { timeout: 5000, windowsHide: true });
        return { available: true, detail: stdout.trim() };
      } catch {
        return { available: false, detail: "Install Codex or point UNIMUX_CODEX_PATH at its executable" };
      }
    },
    async commands(cwd) {
      const rpc = connect(cwd);
      try {
        await initialize(rpc);
        return [...(await listSkills(rpc, cwd)).map(({ path: _, ...command }) => command), COMPACT, USAGE];
      } finally {
        await rpc.close();
      }
    },
    async inspectDraft(cwd) {
      const rpc = connect(cwd);
      const source = new CodexConnections(rpc, cwd);
      rpc.onNotification((method, params) => source.notify(method, params));
      rpc.onClose(() => source.dispose());
      try {
        await initialize(rpc);
        await verifyCodexLogin(rpc, context);
        return { source, valid: () => !rpc.closed, release: () => rpc.close() };
      } catch (error) { await rpc.close(); throw error; }
    },
    open(config) {
      return CodexSession.open(connect(config.cwd, config.shellEnv), config, context);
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
  await rpc.request("initialize", init);
  rpc.notify("initialized");
}

async function listSkills(rpc: CodexRpc, cwd: string): Promise<(ProviderCommand & { path: string })[]> {
  const data = record(await rpc.request("skills/list", { cwds: [cwd] }))?.data;
  const skills = Array.isArray(data) ? record(data[0])?.skills : undefined;
  if (!Array.isArray(skills)) return [];
  const commands = new Map<string, ProviderCommand & { path: string }>();
  for (const value of skills) {
    const skill = record(value);
    if (!skill?.enabled || typeof skill.name !== "string" || typeof skill.path !== "string" ||
        !/^[a-z\d][a-z\d_-]*$/i.test(skill.name) ||
        commands.has(skill.name)) continue;
    const short = record(skill.interface)?.shortDescription ?? skill.description;
    commands.set(skill.name, {
      kind: "skill", id: `skill:${skill.name}`, name: skill.name, description: typeof short === "string" ? short : "",
      argumentHint: "[instructions]", path: skill.path,
    });
  }
  return [...commands.values()];
}

type RequestScope = { threadId: string; nativeTurnId: string | null; request: NonNullable<ProviderConfig["request"]>; approvalItems?: Map<string, ApprovalItem> };

class CodexSession implements ProviderSession {
  private readonly nativeTurns = new Map<string, Map<string, ApprovalItem>>();
  private readonly completedTurns = new Set<string>();
  private readonly childThreads = new Set<string>();
  private readonly childReplies = new Map<string, string>();
  private readonly background: CodexBackgroundWork;
  private discoveringBackground = false;
  private readonly pendingRequests = new Map<string | number, { controller: AbortController; threadId: string; turnId: string | null }>();
  private readonly resolvedRequests = new Set<string>();
  private readonly rootTurns = new Set<string>();
  private localTurn?: Promise<void>;
  private active?: ActiveTurn;
  private readonly wakes = new Map<string, ActiveTurn>();
  private readonly directChildren = new Set<string>();
  private readonly siblingResults = new Map<string, string>();
  private readonly reports = new Map<string, { text: string; taskId?: string }>();
  private parentCompleted = false;
  private activityRevision = 0;
  private context?: ContextWindow;
  private contextModel?: string;
  private readonly inventory: CodexConnections;
  private currentPolicy?: string;

  static async open(rpc: CodexRpc, config: ProviderConfig, login?: LoginContext): Promise<CodexSession> {
    // Native frames can arrive in the same pipe read as the attach response.
    // Capture them before initialization, then route only after verifying the root.
    const ready = Promise.withResolvers<CodexSession | undefined>();
    const early: { method: string; params: unknown; chars: number }[] = [];
    rpc.onNotification((method, params, chars) => {
      early.push({ method, params, chars });
    });
    const handle = (method: string, run: (session: CodexSession, params: unknown, id: string | number | null) => Promise<unknown>) => {
      rpc.handle(method, async (params, id) => {
        const session = await ready.promise;
        if (!session) throw new Error("Codex thread attachment failed");
        return run(session, params, id);
      });
    };
    handle("item/commandExecution/requestApproval", (s, p, id) => s.approve("commandExecution", p, id));
    handle("item/fileChange/requestApproval", (s, p, id) => s.approve("fileChange", p, id));
    handle("item/tool/requestUserInput", (s, p, id) => s.question(p, id));
    handle("item/permissions/requestApproval", (s, p, id) => s.permissions(p, id));
    handle("mcpServer/elicitation/request", (s, p, id) => s.elicitation(p, id));
    handle("tool/requestUserInput", (s, p, id) => s.question(p, id));
    try {
      await initialize(rpc);
      await verifyCodexLogin(rpc, login);
      const { cwd, model, nativeSessionId } = config;
      // PATH is inherited from the App Server process so a configured shell PATH still wins.
      const overrides = Object.entries(config.shellEnv ?? {}).filter(([key]) => key !== "PATH");
      const thread = {
        cwd, model, developerInstructions: config.instructions,
        config: Object.fromEntries(overrides.map(([key, value]) => [`shell_environment_policy.set.${key}`, value])),
      };
      const result = nativeSessionId
        ? await rpc.request("thread/resume", { ...thread, threadId: nativeSessionId, excludeTurns: true } satisfies ThreadResumeParams)
        : await rpc.request("thread/start", thread satisfies ThreadStartParams);
      const threadId = record(record(result)?.thread)?.id;
      if (typeof threadId !== "string" || (nativeSessionId && threadId !== nativeSessionId)) throw new Error("Codex App Server did not return the requested thread");
      const session = new CodexSession(rpc, threadId, cwd, !!nativeSessionId, config.onUsage, config.request, config.onBackgroundWork,
        new CodexPermissions(codexPermissionBaseline(result)), record(result)?.model as string | undefined, config, login);
      session.observeSettings(record(result));
      for (const { method, params, chars } of early) session.notify(method, params, chars);
      ready.resolve(session);
      if (nativeSessionId) void session.restoreBackgroundWork();
      return session;
    } catch (error) {
      ready.resolve(undefined);
      await rpc.close();
      throw error;
    }
  }

  private constructor(
    private readonly rpc: CodexRpc,
    private readonly threadId: string,
    private readonly cwd: string,
    private hasConversation: boolean,
    private readonly onUsage: ProviderConfig["onUsage"],
    private readonly sessionRequest: ProviderConfig["request"],
    onBackgroundWork: ProviderConfig["onBackgroundWork"],
    private readonly permissionPolicy: CodexPermissions,
    private readonly initialModel?: string,
    private readonly telemetry: Pick<ProviderConfig, "onContext" | "onTelemetryChanged" | "openTurn" | "backgroundReported"> = {},
    private readonly login?: LoginContext,
  ) {
    this.inventory = new CodexConnections(rpc, cwd, threadId);
    this.background = new CodexBackgroundWork(rpc, threadId, () => [threadId, ...this.childThreads], onBackgroundWork);
    rpc.onClose((error) => {
      this.inventory.dispose();
      this.telemetry.onTelemetryChanged?.("metadata");
      this.background.close();
      this.cancelRequests();
      for (const wake of this.wakes.values()) wake.completed.resolve({ outcome: "failed", error: error.message });
      this.active?.compaction?.reject(error);
      this.active?.completed.resolve({ outcome: "failed", error: error.message });
    });
    rpc.onNotification((method, params, frameChars) => this.notify(method, params, frameChars));
  }

  private observeWake(id: string) {
    if (this.wakes.has(id)) return;
    this.telemetry.openTurn?.(context => {
      const wake = codexTurn(context);
      wake.remoteId = id;
      wake.started = Promise.resolve(id);
      this.wakes.set(id, wake);
      context.saveSessionId(this.threadId);
      return wake.completed.promise.finally(() => this.wakes.delete(id));
    });
  }

  private continueParent() {
    if (!this.parentCompleted || this.closed || this.rootTurns.size || this.localTurn || !this.reports.size) return;
    const reports = [...this.reports.values()];
    const earlier = [...this.siblingResults].filter(([id]) => !this.reports.has(id)).map(([, text]) => text);
    const input = [...earlier, ...reports.map(report => report.text)].join("\n");
    if (!this.background.hasActiveChild(this.directChildren)) this.siblingResults.clear();
    this.reports.clear();
    this.parentCompleted = false;
    this.telemetry.openTurn?.(context => {
      for (const report of reports) if (report.taskId) this.telemetry.backgroundReported?.(report.taskId);
      return this.run(input, context);
    });
  }

  private async restoreBackgroundWork() {
    if (this.discoveringBackground || this.closed) return;
    this.discoveringBackground = true;
    try {
      for await (const page of codexPages(this.rpc,"thread/loaded/list",{})) for (const id of page) {
        if (typeof id !== "string" || id === this.threadId || this.closed || !await this.confirmThread(id)) continue;
        const revision = this.activityRevision;
        const details = record(record(await this.rpc.request("thread/read", { threadId: id, includeTurns: false }))?.thread);
        if (!this.closed && this.ownsThread(id) && revision === this.activityRevision && record(details?.status)?.type === "active") {
          this.background.childStarted(id, details);
        }
      }
    } catch { /* Live notifications still provide the authoritative updates. */ }
    finally {
      this.discoveringBackground = false;
      this.background.changed();
    }
  }

  stopBackgroundWork(id: string) { return this.background.stop(id); }

  get closed(): boolean {
    return this.rpc.closed;
  }

  async canReleaseIdle(): Promise<boolean> {
    if (this.localTurn || this.closed || this.pendingRequests.size || this.inventory.authenticating) return false;
    const revision = this.activityRevision;
    // Paseo inspects all loaded threads, since subagents own their own terminals.
    // Treat unsupported, incomplete, or malformed inventories as a veto.
    const stillIdle = () => !this.localTurn && !this.closed && !this.pendingRequests.size && !this.inventory.authenticating && this.activityRevision === revision;
    const ids = new Set([this.threadId]);
    for await (const page of codexPages(this.rpc,"thread/loaded/list",{})) {
      if (!stillIdle() || !page.every((id): id is string=>typeof id==="string")) return false;
      for (const id of page) ids.add(id);
    }
    for (const threadId of ids) {
      if (!stillIdle()) return false;
      const details = record(await this.rpc.request("thread/read", { threadId, includeTurns: false }));
      const status = record(record(details?.thread)?.status)?.type;
      if (status !== "idle" || !stillIdle()) return false;
      for await (const page of codexPages(this.rpc,"thread/backgroundTerminals/list",{threadId},1)) {
        if (page.length || !stillIdle()) return false;
      }
    }
    if (!stillIdle()) return false;
    const goal = record(await this.rpc.request("thread/goal/get", { threadId: this.threadId }))?.goal;
    const goalStatus = record(goal)?.status;
    return stillIdle() && (goal === null || goalStatus === "paused" || goalStatus === "complete");
  }

  async commands() {
    return [...(await listSkills(this.rpc, this.cwd)).map(({ path: _, ...command }) => command), COMPACT, USAGE];
  }

  runCommand(id: string, args: string, context: ProviderTurn) {
    return this.submit(() => this.command(id, args, context));
  }

  private async command(id: string, args: string, context: ProviderTurn): Promise<TurnResult> {
    if (context.signal.aborted) return { outcome: "interrupted" };
    if (id === USAGE.id) {
      if (args || context.attachments?.length) return { outcome: "failed", error: "Codex /usage takes no arguments or attachments." };
      await verifyCodexLogin(this.rpc, this.login);
      const result = await this.rpc.request("account/rateLimits/read", {});
      const windows = codexUsageSnapshot(result);
      this.onUsage?.({ type: "update", windows });
      const itemId = "usage";
      context.update({ type: "message.delta", itemId, delta: windows.length
        ? windows.map(window => `${window.bucket ? window.bucket.name + " " : ""}${window.label}: ${window.used}% used${window.resetsAt ? `, resets ${window.resetsAt}` : ""}`).join("\n")
        : "The provider did not report subscription usage limits." });
      context.update({ type: "message.completed", itemId });
      return { outcome: "completed" };
    }
    if (id === COMPACT.id) {
      if (!this.hasConversation || args || context.attachments?.length) return { outcome: "failed", error: "Codex /compact needs an existing chat and takes no arguments." };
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
    const nativeName = skill.name;
    const text = args ? `$${nativeName} ${args}` : `$${nativeName}`;
    return this.runTurn(context, [
      ...codexInput(text, context),
      { type: "skill", name: nativeName, path: skill.path },
    ]);
  }

  run(text: string, context: ProviderTurn): Promise<TurnResult> {
    return this.submit(() => this.runTurn(context, codexInput(text, context)));
  }

  // Reserve the local submission before policy, skill or login reads. Native
  // turns still claim their own IDs independently while those reads are pending.
  private async submit(run: () => Promise<TurnResult>) {
    const previous = this.localTurn;
    const done = Promise.withResolvers<void>();
    this.localTurn = done.promise;
    try {
      if (previous) await previous;
      return await run();
    } finally {
      done.resolve();
      if (this.localTurn === done.promise) {
        this.localTurn = undefined;
        if (this.reports.size) setImmediate(() => this.continueParent());
      }
    }
  }

  async steer(text: string, input: SteeringInput) {
    const active = this.controlledTurn();
    if (!active || active.context.turnId !== input.turnId) throw new SteeringRejected("Codex is not accepting steering input yet");
    try { await verifyCodexLogin(this.rpc, this.login); }
    catch (error) { throw new SteeringRejected(errorMessage(error)); }
    if (active.terminal || active.compaction || active.context.signal.aborted) throw new SteeringRejected("Codex is not accepting steering input yet");
    const expectedTurnId = await active.started?.catch(() => undefined);
    if (!expectedTurnId || this.controlledTurn() !== active || active.terminal || active.context.signal.aborted) throw new SteeringRejected("The Codex turn finished before steering");
    active.steers.set(input.clientMessageId, input.report);
    const response = record(await this.rpc.request("turn/steer", { threadId: this.threadId, expectedTurnId,
      input: codexInput(text, input), clientUserMessageId: input.clientMessageId }).catch(error => {
      if (definitiveSteerRejection(error)) {
        active.steers.delete(input.clientMessageId);
        throw new SteeringRejected(errorMessage(error));
      }
      throw error;
    }));
    if ((response?.turnId ?? record(response?.turn)?.id) !== expectedTurnId) throw new Error("Codex did not confirm the intended turn");
    input.report({ status: "accepted" });
  }

  private async runTurn(context: ProviderTurn, input?: TurnStartParams["input"]): Promise<TurnResult> {
    if (context.signal.aborted) return { outcome: "interrupted" };
    const settings = context.settings;
    const model = settings?.model ?? this.initialModel;
    let policy: Awaited<ReturnType<CodexPermissions["forTurn"]>> | undefined;
    if (input) {
      try {
        policy = await this.permissionPolicy.forTurn(settings?.options?.permissions, this.rpc, { cwd: this.cwd, threadId: this.threadId, model });
      } catch (error) { return { outcome: "failed", error: errorMessage(error) }; }
    }
    // A provider-owned wake-up may outlive the foreground message. A new
    // queued message must not become an implicit steer of that native turn.
    while (!context.signal.aborted && !this.closed) {
      if (!this.rootTurns.size) {
        await verifyCodexLogin(this.rpc, this.login);
        // account/read can deliver a new turn/started alongside its reply.
        if (!this.rootTurns.size) break;
      }
      await delay(100, undefined, { signal: context.signal }).catch(() => {});
    }
    if (context.signal.aborted) return { outcome: "interrupted" };
    if (this.closed) return { outcome: "failed", error: "Codex session closed" };
    const active = codexTurn(context);
    this.active = active;
    let timer: NodeJS.Timeout | undefined;
    this.contextModel = model;
    const options = settings?.options;
    const effort = typeof options?.effort === "string" ? options.effort : undefined;
    const start = input ? this.rpc.request("turn/start", {
      threadId: this.threadId, input, model, effort,
      serviceTier: options?.speed === "normal" ? "default" : options?.speed,
      ...policy,
      collaborationMode: options?.agentMode && model ? {
        mode: options.agentMode === "plan" ? "plan" : "default",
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
      for (const { method, params } of active.early) {
        const nativeId = nonempty(record(params.turn)?.id ?? params.turnId);
        if (!nativeId) continue;
        if (nativeId !== id && method === "turn/started") this.observeWake(nativeId);
        const recipient = nativeId === id ? active : this.wakes.get(nativeId);
        if (recipient) this.route(recipient, method, params);
      }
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
    } catch (error) {
      const data = error instanceof JSONRPCErrorException ? record(error.data) : undefined;
      const code = codexErrorCode(data?.codexErrorInfo ?? data?.error, this.onUsage);
      if (code) return { outcome: "failed", error: errorMessage(error), errorCode: code };
      throw error;
    } finally {
      clearTimeout(timer);
      if (this.active === active) this.active = undefined;
      if (active.remoteId) this.cancelRequests(this.threadId, active.remoteId);
    }
  }

  private controlledTurn() {
    return this.active ?? this.wakes.values().next().value;
  }

  async interrupt(turnId: string): Promise<void> {
    const active = this.controlledTurn();
    if (!active || active.context.turnId !== turnId) return;
    await (active.interruption ??= this.interruptTurn(active));
  }

  private async interruptTurn(active: ActiveTurn): Promise<void> {
    const turnId = await active.started;
    if (!turnId || this.controlledTurn() !== active) return;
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
      for await (const page of codexPages(this.rpc,"thread/backgroundTerminals/list",{threadId:this.threadId})) {
        for (const entry of page) {
          const terminal = record(entry);
          if (typeof terminal?.itemId !== "string" || !unresolved.has(terminal.itemId)) continue;
          if (typeof terminal.processId !== "string" || !terminal.processId) {
            throw new Error("Codex did not identify an interrupted terminal");
          }
          processes.add(terminal.processId);
        }
      }
    }
    await Promise.all([...processes].map(async (processId) => {
      const result = record(await this.rpc.request("thread/backgroundTerminals/terminate", { threadId: this.threadId, processId }));
      if (typeof result?.terminated !== "boolean") throw new Error("Codex did not confirm terminal cleanup");
    }));
  }

  async readContext() { return this.context; }

  private observed?: ChatSettings;
  appliedSettings() { return this.observed; }

  private observeSettings(settings: Record<string, unknown> | undefined) {
    if (!settings) return;
    const model = nonempty(settings.model);
    const options: OptionSelections = {};
    const effort = nonempty(settings.effort ?? settings.reasoningEffort);
    if (effort) options.effort = effort;
    const tier = nonempty(settings.serviceTier);
    if (tier) options.speed = tier === "default" ? "normal" : tier;
    const mode = record(settings.collaborationMode)?.mode;
    if (mode === "default" || mode === "plan") options.agentMode = mode === "default" ? "agent" : mode;
    const profile = nonempty(record(settings.activePermissionProfile)?.id);
    if (profile) options.permissions = profileChoiceId(profile);
    this.observed = model || Object.keys(options).length ? { model, options } : undefined;
  }

  permissionSummary() { return this.currentPolicy ?? this.permissionPolicy.summary; }

  async connections() { await verifyCodexLogin(this.rpc, this.login); return this.inventory; }

  close(): Promise<void> {
    this.background.close();
    this.cancelRequests();
    return this.rpc.close();
  }

  private notify(method: string, payload: unknown, _frameChars: number): void {
    if (method === "account/rateLimits/updated") {
      this.onUsage?.({ type: "update", windows: codexUsageEvent(payload) });
      return;
    }
    if (method === "thread/status/changed" || method === "thread/started" || method === "thread/closed" ||
        method.startsWith("turn/") || method.startsWith("item/") || method.startsWith("thread/goal/")) {
      this.activityRevision++;
    }
    const params = record(payload);
    if (!params) return;
    if (method === "thread/started") {
      const thread = record(params.thread);
      if (typeof thread?.id === "string" && typeof thread.parentThreadId === "string" &&
          this.ownsThread(thread.parentThreadId) && thread.id !== this.threadId) {
        this.childThreads.add(thread.id);
        if (thread.parentThreadId === this.threadId) this.directChildren.add(thread.id);
        this.background.childStarted(thread.id, thread);
        this.background.changed();
      }
    }
    const threadId = nonempty(params.threadId);
    this.inventory.notify(method, params);
    if (!threadId) return;
    if (method === "thread/settings/updated" && threadId === this.threadId) {
      const settings = record(params.threadSettings);
      const values = [record(settings?.sandboxPolicy)?.type, settings?.approvalPolicy, settings?.approvalsReviewer].filter((value): value is string => typeof value === "string");
      this.observeSettings(settings);
      if (values.length) this.currentPolicy = values.join(" · ");
      this.telemetry.onTelemetryChanged?.("metadata");
      return;
    }
    if (method === "thread/tokenUsage/updated" && threadId === this.threadId) {
      const usage = record(params.tokenUsage);
      const context = contextWindow(record(usage?.last)?.totalTokens, usage?.modelContextWindow);
      if (context) {
        this.context = { ...context, model: this.contextModel ?? this.initialModel, nativeSessionId: this.threadId };
        this.telemetry.onContext?.(this.context);
      }
      return;
    }
    if (method === "thread/closed") {
      this.background.threadClosed(threadId);
      this.cancelRequests(threadId);
      this.childThreads.delete(threadId);
      this.directChildren.delete(threadId);
      const threadPrefix = JSON.stringify([threadId]).slice(0, -1) + ",";
      for (const key of this.resolvedRequests) if (key.startsWith(threadPrefix)) this.resolvedRequests.delete(key);
      for (const key of this.nativeTurns.keys()) {
        if (key.startsWith(threadPrefix)) { this.nativeTurns.delete(key); this.childReplies.delete(key); }
      }
      if (threadId === this.threadId) {
        this.rootTurns.clear();
        for (const wake of this.wakes.values()) wake.completed.resolve({outcome: "failed", error: "Codex closed its thread"});
        const active = this.active;
        if (active && !active.terminal) {
          active.terminal = true;
          active.compaction?.reject(new Error("Codex closed its thread"));
          active.completed.resolve({ outcome: "failed", error: "Codex closed its thread before completing the turn" });
        }
      }
      return;
    }
    const nativeId = nonempty(record(params.turn)?.id ?? params.turnId);
    if (method === "serverRequest/resolved" && (typeof params.requestId === "number" || typeof params.requestId === "string")) {
      const pending = this.pendingRequests.get(params.requestId);
      if (pending?.threadId === threadId) pending.controller.abort();
      else this.resolvedRequests.add(JSON.stringify([threadId, params.requestId]));
      return;
    }
    const key = nativeId && this.nativeTurnKey(threadId, nativeId);
    if (key && method === "turn/started" && this.ownsThread(threadId)) {
      if (this.completedTurns.has(key)) return;
      if (threadId === this.threadId && nativeId) {
        this.parentCompleted = false;
        if (!this.active || this.active.terminal || this.active.remoteId && this.active.remoteId !== nativeId) this.observeWake(nativeId);
      }
      this.nativeTurns.set(key, new Map());
      if (threadId === this.threadId && nativeId) this.rootTurns.add(nativeId);
    }
    if (key && nativeId && method === "turn/completed") {
      if (this.completedTurns.has(key)) return;
      if (threadId === this.threadId) this.parentCompleted = record(params.turn)?.status === "completed";
      if (this.directChildren.has(threadId) && (this.parentCompleted || this.rootTurns.size)) {
        const turn = record(params.turn);
        if (turn?.status === "completed" || turn?.status === "failed") {
          const messages = Array.isArray(turn.items) ? turn.items.map(record).filter(i => i?.type === "agentMessage" && typeof i.text === "string").map(i => i!.text) : [];
          const detail = messages.join("\n") || this.childReplies.get(key) || `The child turn ${turn.status}. Retrieve its result and continue the user's task.`;
          const text = `Child ${threadId}: ${detail}`;
          this.siblingResults.set(threadId, text);
          if (this.parentCompleted && !this.rootTurns.size) {
            this.reports.set(threadId, { text, taskId: this.background.childId(threadId) });
            setImmediate(() => this.continueParent());
          }
        }
      }
      this.childReplies.delete(key);
      this.nativeTurns.delete(key);
      if (threadId === this.threadId) this.rootTurns.delete(nativeId);
      this.completedTurns.add(key);
      if (this.completedTurns.size > 2048) this.completedTurns.delete(this.completedTurns.values().next().value!);
      this.cancelRequests(threadId, nativeId);
    }
    if (!this.ownsThread(threadId)) return;
    if (method === "item/started" || method === "item/completed") {
      const item = record(params.item);
      if (item?.type === "collabAgentToolCall" && item.tool === "spawnAgent" && Array.isArray(item.receiverThreadIds)) {
        for (const child of item.receiverThreadIds) if (typeof child === "string" && child !== this.threadId) {
          this.childThreads.add(child);
          if (threadId === this.threadId) this.directChildren.add(child);
        }
      } else if (item?.type === "subAgentActivity" && item.kind === "started" && typeof item.agentThreadId === "string" && item.agentThreadId !== this.threadId) {
        this.childThreads.add(item.agentThreadId);
        if (threadId === this.threadId) this.directChildren.add(item.agentThreadId);
      }
    }
    const origin = threadId === this.threadId && nativeId && nativeId === this.active?.remoteId ? this.active.context.turnId : undefined;
    this.background.observe(threadId, method, params, origin);
    if (threadId !== this.threadId && method === "turn/completed" && !this.reports.has(threadId)) {
      const id = this.background.childId(threadId);
      if (id) this.telemetry.backgroundReported?.(id);
    }
    if (threadId === this.threadId && method === "turn/completed") {
      void this.restoreBackgroundWork();
      if (!this.parentCompleted) {
        // A stopped parent must not carry a deferred report into an unrelated prompt.
        for (const { taskId } of this.reports.values()) if (taskId) this.telemetry.backgroundReported?.(taskId);
        this.reports.clear();
        this.siblingResults.clear();
      } else if (this.reports.size) setImmediate(() => this.continueParent());
      else if (!this.background.hasActiveChild(this.directChildren)) this.siblingResults.clear();
    }
    if (key && (method === "item/started" || method === "item/completed")) {
      const item = record(params.item);
      if (method === "item/completed" && this.directChildren.has(threadId) && item?.type === "agentMessage" && typeof item.text === "string") this.childReplies.set(key, item.text);
      const cache = this.nativeTurns.get(key);
      if (cache && item && typeof item.id === "string") {
        if (method === "item/completed") cache.delete(item.id);
        else this.rememberApprovalItem(cache, item.id, item);
      }
    }
    const active = (nativeId && this.wakes.get(nativeId)) || this.active;
    if (!active || threadId !== this.threadId) return;
    if (!routedNotifications.has(method)) return;
    // turn/start is the authority. A notification for a previous or autonomous
    // turn may arrive before its response, even in the same pipe read.
    if (!active.remoteId) {
      if (active.compaction && (method === "item/started" || method === "item/completed") &&
          record(params.item)?.type === "contextCompaction" && typeof params.turnId === "string") {
        active.compaction.resolve(params.turnId);
      }
      active.early.push({ method, params });
      return;
    }
    this.route(active, method, params);
  }

  private route(active: ActiveTurn, method: string, params: Record<string, unknown>): void {
    const turn = record(params.turn);
    const eventTurn = turn?.id ?? params.turnId;
    if (eventTurn !== active.remoteId || active.terminal) return;
    if (method === "turn/completed" && turn) {
      active.terminal = true;
      const status = turn.status;
      const errorDetail = record(turn.error);
      const error = errorDetail?.message;
      const errorCode = codexErrorCode(errorDetail?.codexErrorInfo, this.onUsage);
      if (status === "completed" && active.compaction) {
        const itemId = `compaction:${active.remoteId}`;
        active.context.update({ type: "message.delta", itemId, delta: "Conversation context compacted." });
        active.context.update({ type: "message.completed", itemId });
      }
      active.completed.resolve({
        outcome: status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed",
        ...(status !== "completed" && status !== "interrupted" ? {
          error: typeof error === "string" ? error : "Codex did not complete the turn",
          ...(errorCode && { errorCode }),
        } : {}),
      });
    } else if (method === "error") {
      if (params.willRetry === true && active.answer) active.answer.retry = true;
    } else if (method === "turn/plan/updated") {
      const update = codexPlan(params, `plan:${active.remoteId}`);
      if (update) active.context.update(update);
    } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/summaryPartAdded" ||
        method === "item/plan/delta" || method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta") {
      const itemId = nonempty(params.itemId);
      if (!itemId) return;
      const reasoning = method.startsWith("item/reasoning/");
      const plan = method === "item/plan/delta";
      if ((reasoning || plan) && !active.activityIds.has(itemId)) {
        active.activityIds.add(itemId);
        active.context.update({ type: "activity.updated", category: reasoning ? "reasoning" : "plan",
          itemId, name: reasoning ? "Reasoning" : "Proposed plan", status: "running" });
      }
      const delta = method === "item/reasoning/summaryPartAdded" && Number(params.summaryIndex) > 0 ? "\n\n" : params.delta;
      if (typeof delta === "string" && delta) active.context.update({ type: "activity.delta", itemId,
        channel: reasoning || plan ? "detail" : "output", delta });
    } else if (method === "item/agentMessage/delta") {
      this.delta(active, params);
    } else if (method === "item/started" || method === "item/completed") {
      this.item(active, record(params.item), method === "item/completed");
    }
  }

  private delta(active: ActiveTurn, params: Partial<AgentMessageDeltaNotification>): void {
    const { itemId, delta } = params;
    if (typeof itemId !== "string" || typeof delta !== "string" || !delta) return;
    const metadata = active.messageMetadata.get(itemId);
    if (metadata?.question) return;
    if (active.answer?.id === itemId) {
      // A retry can also resume the same item.
      active.answer.retry = undefined;
    } else if (!active.messages.has(itemId) && !metadata?.delivery && (!metadata?.phase || metadata.phase === "final")) {
      const previous = active.answer;
      const final = metadata?.phase === "final";
      // Codex can silently retry its first WebSocket disconnect. A new synchronous
      // final replacing an open final also identifies the abandoned attempt.
      if (previous?.retry || (previous?.final && final)) {
        active.context.update({ type: "message.completed", itemId: previous.id, superseded: true });
      }
      active.answer = { id: itemId, final };
    }
    active.messages.add(itemId);
    active.context.update({ type: "message.delta", itemId, delta, phase: metadata?.phase, delivery: metadata?.delivery });
  }

  private item(active: ActiveTurn, item: Record<string, unknown> | undefined, complete: boolean): void {
    if (!item || typeof item.id !== "string") return;
    const itemId = item.id;
    if (item.type === "userMessage" && typeof item.clientId === "string") {
      active.steers.get(item.clientId)?.({ status: "applied" });
      active.steers.delete(item.clientId);
      return;
    }
    if (item.type === "agentMessage") {
      const metadata = messageMetadata(item);
      active.messageMetadata.set(itemId,metadata);
      if (!complete) return;
      const questions = metadata.question ? asyncQuestions(item) : [];
      if (questions.length) {
        active.context.update({type:"question.asked",itemId,questions});
      } else {
        if (!active.messages.has(itemId) && typeof item.text === "string") this.delta(active, { itemId, delta: item.text });
        active.context.update({ type: "message.completed", itemId, phase: metadata.phase, delivery: metadata.delivery, text: typeof item.text === "string" ? item.text : undefined });
      }
      if (active.answer?.id === itemId) active.answer = undefined;
      active.messages.delete(itemId);
      active.messageMetadata.delete(itemId);
      return;
    }
    if (item.type === "imageGeneration") {
      const media = {itemId,category:"image" as const};
      const activity = {type:"tool.updated" as const,...media,name:"Image"};
      if (!complete) { active.context.update({...activity,status:"running"}); return; }
      if (item.status === "completed" && !item.failure) {
        if (typeof item.savedPath === "string") {
          active.context.update({type:"media.output",...media,source:{path:item.savedPath}});
          return;
        }
        if (typeof item.result === "string") {
          const source = codexImageData(item.result);
          if (source) {
            active.context.update({type:"media.output",...media,source});
            return;
          }
        }
      }
      active.context.update({...activity,status:"failed",detail:typeof item.failure==="string" ? item.failure : "Provider did not supply usable image content"});
      return;
    }
    if (active.context.turnId) {
      if (item.type === "commandExecution") this.background.linkCommand(this.threadId, item, active.context.turnId);
      else this.background.collaboration(item, active.context.turnId);
    }
    const activity = codexActivity(item, complete);
    if (!activity) return;
    active.activityIds.add(itemId);
    if (item.type === "commandExecution") {
      if (complete && (item.status === "completed" || item.status === "declined")) active.commands.delete(itemId);
      else active.commands.set(itemId, nonempty(item.processId) ?? active.commands.get(itemId));
    }
    if (complete) active.approvalItems.delete(itemId);
    else this.rememberApprovalItem(active.approvalItems, itemId, item);
    active.context.update(activity);
  }

  private rememberApprovalItem(items: Map<string, ApprovalItem>, id: string, item: Record<string, unknown>): void {
    const approval = codexApprovalItem(item);
    items.delete(id);
    if (!approval) return;
    items.set(id, approval);
  }

  private async approve(kind: ApprovalItem["kind"], input: unknown, id: string | number | null) {
    const params = record(input);
    const active = await this.requestTurn(params);
    if (!active || !params || id === null || typeof params.itemId !== "string") return { decision: "cancel" };
    const item = active.approvalItems?.get(params.itemId);
    const approval = codexApprovalDescription(kind, params, item);
    if (!approval) return { decision: "cancel" };
    const choices = codexApprovalChoices(params.availableDecisions);
    if (!choices.some(choice => choice.effect === "allow")) return { decision: "cancel" };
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
    const response = await this.request(active, id, {
      kind: "approval",
      title: "Grant additional Codex permissions for this turn?",
      detail: { kind: "permissions", permissions: detail },
      itemId: nonempty(params?.itemId),
      choices: [{ id: "accept", label: "Grant for this turn", effect: "allow", scope: "turn" }, { id: "decline", label: "Deny", effect: "deny" }],
    });
    return "choice" in response && response.choice === "accept" ? { permissions, scope: "turn" } : denied;
  }

  private async question(input: unknown, id: string | number | null) {
    const params = record(input);
    const active = await this.requestTurn(params);
    if (!active || id === null || !Array.isArray(params?.questions)) return { answers: {} };
    const questions = params.questions.flatMap(codexQuestion);
    if (!questions.length) return { answers: {} };
    const response = await this.request(active, id, { kind: "question", questions });
    const answers = "answers" in response
      ? Object.fromEntries(Object.entries(response.answers).map(([key, values]) => [key, { answers: values }]))
      : {};
    return { answers };
  }

  private async elicitation(input: unknown, id: string | number | null) {
    const params = record(input);
    const scope = await this.requestTurn(params, true);
    const elicitation = codexElicitation(params);
    if (!scope || id === null || !elicitation) return { action: "cancel" };
    return elicitation.respond(await this.request(scope, id, elicitation.interaction));
  }

  private ownsThread(id: string) {
    return id === this.threadId || this.childThreads.has(id);
  }

  private nativeTurnKey(threadId: string, turnId: string) {
    return JSON.stringify([threadId, turnId]);
  }

  private async confirmThread(threadId: string): Promise<boolean> {
    if (this.ownsThread(threadId)) return true;
    // A restored subagent may have started before we attached notifications.
    // Follow only app-server-verified parent links back to this root.
    const chain: string[] = [];
    let current = threadId;
    while (!this.ownsThread(current) && !chain.includes(current)) {
      const result = record(await this.rpc.request("thread/read", { threadId: current, includeTurns: false }).catch(() => undefined));
      const thread = record(result?.thread);
      if (thread?.id !== current || typeof thread.parentThreadId !== "string") return false;
      chain.push(current);
      current = thread.parentThreadId;
    }
    if (this.closed || !this.ownsThread(current)) return false;
    for (const child of chain) this.childThreads.add(child);
    return true;
  }

  private async requestTurn(params: Record<string, unknown> | undefined, allowSession = false): Promise<RequestScope | undefined> {
    this.activityRevision++;
    const threadId = nonempty(params?.threadId);
    if (!threadId || this.closed || !await this.confirmThread(threadId)) return;
    if (allowSession && this.sessionRequest) return { threadId, nativeTurnId: null, request: this.sessionRequest };
    const active = this.active;
    const nativeTurnId = nonempty(params?.turnId) ?? null;
    const id = threadId === this.threadId ? await active?.started?.catch(() => undefined) : undefined;
    if (active && id && nativeTurnId === id && this.active === active && !active.terminal) {
      return { threadId, nativeTurnId, request: active.context.request, approvalItems: active.approvalItems };
    }
    const key = nativeTurnId && this.nativeTurnKey(threadId, nativeTurnId);
    if (key && this.completedTurns.has(key)) return;
    if (threadId !== this.threadId && nativeTurnId) {
      this.background.childRequest(threadId, nativeTurnId);
    }
    // The request itself originates on the verified native session transport.
    // A missing start notification is not a reason to deny live background work.
    if (this.sessionRequest && (nativeTurnId || allowSession) && !this.closed) {
      return { threadId, nativeTurnId, request: this.sessionRequest, approvalItems: key ? this.nativeTurns.get(key) : undefined };
    }
  }

  private async request(scope: RequestScope, id: string | number, interaction: Interaction): Promise<InteractionResponse> {
    if (this.resolvedRequests.delete(JSON.stringify([scope.threadId, id])) || this.closed) return { cancel: true };
    const controller = new AbortController();
    this.pendingRequests.set(id, { controller, threadId: scope.threadId, turnId: scope.nativeTurnId });
    try { return await scope.request(interaction, controller.signal); }
    finally { this.pendingRequests.delete(id); }
  }

  private cancelRequests(threadId?: string, turnId?: string) {
    for (const request of this.pendingRequests.values()) {
      if ((!threadId || request.threadId === threadId) && (!turnId || request.turnId === turnId)) request.controller.abort();
    }
  }

}

const routedNotifications = new Set([
  "error", "turn/started", "turn/completed", "item/agentMessage/delta", "item/started", "item/completed", "serverRequest/resolved",
  "turn/plan/updated", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/plan/delta",
  "item/commandExecution/outputDelta", "item/fileChange/outputDelta",
]);

/** Only native errors that prove admission was refused are definitive. Transport failures may follow acceptance. */
function definitiveSteerRejection(error: unknown): boolean {
  if (!(error instanceof JSONRPCErrorException)) return false;
  if (error.code === -32601) return true;
  if (error.code !== -32600) return false;
  const info = record(record(error.data)?.codexErrorInfo);
  return !!record(info?.activeTurnNotSteerable) || error.message === "no active turn to steer" ||
    /^expected active turn id `[^`]+` but found `[^`]+`$/.test(error.message) || error.message === "active turn uses a different output schema";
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
      ? option.description : undefined, ...(typeof option.preview === "string" && { preview: option.preview }) }];
  }) : undefined;
  return [{
    id: item.id, prompt: item.question,
    header: typeof item.header === "string" ? item.header : undefined,
    options, allowOther: item.isOther === true, secret: item.isSecret === true,
  }];
}

function messageMetadata(item: Record<string,unknown>): {phase?: "commentary"|"final"|"partial";delivery?: "async";question?: boolean} {
  return {phase:item.phase === "commentary" ? "commentary" : item.phase === "partial_answer" ? "partial" : item.phase === "final_answer" ? "final" : undefined,
    delivery:item.delivery === "async" ? "async" : undefined,question:item.delivery === "async" && Array.isArray(item.questions) && item.questions.length > 0};
}
function asyncQuestions(item: Record<string,unknown>) {
  if (!Array.isArray(item.questions)) return [];
  return item.questions.flatMap((value,index) => {
    const question = record(value);
    if (!question || typeof question.title !== "string" || !question.title.trim()) return [];
    const options = Array.isArray(question.options) ? question.options.filter((option):option is string => typeof option === "string" && !!option.trim()).map((label,index) => ({id:String(index),label:label})) : [];
    return [{id:String(index),prompt:question.title,options,allowOther:true}];
  });
}

function codexErrorCode(info: unknown, onUsage: ProviderConfig["onUsage"]): TurnResult["errorCode"] {
  const status = Object.values(record(info) ?? {}).map(value => record(value)?.httpStatusCode);
  if (info === "usageLimitExceeded") {
    onUsage?.({ type: "refresh" });
    return "rate_limit";
  }
  if (info === "rateLimitExceeded" || status.includes(429)) return "rate_limit";
  if (info === "unauthorized" || status.includes(401)) return "authentication_required";
}

async function generateCodexTitle(request: TitleRequest, rpc: CodexRpc, env: NodeJS.ProcessEnv, context: LoginContext) {
  const cancel = () => { void rpc.close().catch(() => {}); }; // Awaited in finally.
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    request.signal.throwIfAborted();
    await initialize(rpc);
    await verifyCodexLogin(rpc, context);
    return await codexTitle(rpc, request, env);
  } finally {
    request.signal.removeEventListener("abort", cancel);
    await rpc.close();
  }
}
