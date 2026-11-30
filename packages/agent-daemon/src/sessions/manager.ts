import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  MAX_OUTPUT_BUFFER_BYTES, rpcError, type ChatSettings, type AssistantMessage, type Interaction, type InteractionResponse, type PendingRequest,
  type ProviderCommand, type ProviderDetails, type ProviderUpdate, type SessionEvent, type SessionEventBody, type SessionListCursor,
  type SessionSnapshot, type SessionSummary, type ToolUpdate, type TurnOutcome, type TurnResult,
} from "@unimux/agent-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ProviderSession } from "../providers/types.js";
import { isDatabaseBusy, type SessionStore, type StoredSession } from "./store.js";

function validateControls(details: ProviderDetails, patch: ChatSettings, current: ChatSettings = {}) {
  const settings = { ...current, ...patch };
  const model = settings.model ? details.models.find(row => row.id === settings.model) :
    details.models.find(row => row.isDefault) ?? details.models[0];
  function check(label: string, value: string | undefined, choices?: { id: string }[]) {
    if (value !== undefined && !choices?.some(choice => choice.id === value)) {
      throw new RpcError(rpcError.invalidParams, `Unsupported ${label}: ${value}`);
    }
  }
  if (patch.model && !model) throw new RpcError(rpcError.invalidParams, `Unsupported model: ${patch.model}`);
  const effort = patch.model ? settings.effort : patch.effort;
  if (effort && effort !== "default" && !model?.efforts.includes(effort)) {
    throw new RpcError(rpcError.invalidParams, `Unsupported effort: ${effort}`);
  }
  check("speed", patch.model ? settings.speed : patch.speed, model?.speeds);
  check("permissions", patch.model ? settings.permissions : patch.permissions, model?.permissions);
  check("mode", patch.agentMode, details.modes);
}

const MAX_TURN_TEXT_CHARS = 128 * 1024;
const MAX_PENDING_REQUESTS = 16;
const MAX_INTERACTION_BYTES = 32 * 1024;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000;
const RUNTIME_CLOSE_TIMEOUT_MS = 4000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_IDLE_SWEEP_INTERVAL_MS = 60_000;
const SETTLEMENT_RETRY_MS = 5000;
const SESSION_LIST_BYTE_BUDGET = MAX_OUTPUT_BUFFER_BYTES - 1024; // Reserve space for the RPC envelope and request ID.

type Command = { id: string; args: string };
type SendMode = { command: Command } | { literal: true };

export interface SessionTiming {
  interruptTimeoutMs?: number;
  idleTimeoutMs?: number;
  settlementRetryMs?: number;
}

interface PartialMessage {
  text: string;
  startSequence: number;
  startedAt: string;
}

interface ActiveTurn {
  id: string;
  settings: ChatSettings;
  cancelled: boolean;
  controller: AbortController;
  partial: Map<string, PartialMessage>;
  runningTools: Map<string, ToolUpdate>;
  textLength: number;
  outputTruncated?: true;
  pending: Map<string, { request: PendingRequest; resolve(response: InteractionResponse): void }>;
  done?: Promise<void>;
  runtime?: ProviderSession;
  interruptTimer?: NodeJS.Timeout;
  forcedResult: PromiseWithResolvers<TurnResult>;
  retirement?: Promise<TurnResult>;
  settlement?: TurnResult;
  settlementPending?: true;
}

interface ManagedSession extends StoredSession {
  runtime?: ProviderSession;
  opening?: Promise<ProviderSession>;
  closing?: Promise<void>;
  runtimeRetirementFailed?: boolean;
  idleSince?: number;
  probingIdle?: boolean;
  releasing?: Promise<void>;
  active?: ActiveTurn;
}

export class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private stopping = false;
  private readonly idleTimer: NodeJS.Timeout;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly store: SessionStore,
    private readonly timing: SessionTiming = {},
  ) {
    for (const session of store.unfinished()) {
      const turnId = session.summary.turnId;
      if (!turnId) continue;
      const tools = this.terminalToolEvents(session, turnId, store.runningTools(session.summary.id, turnId), "interrupted");
      this.status(session, "idle", null, {
        outcome: "interrupted", error: "Daemon stopped during the turn",
      }, turnId, tools);
    }
    const idleTimeoutMs = timing.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.idleTimer = setInterval(() => this.sweepIdle(idleTimeoutMs),
      Math.min(idleTimeoutMs, MAX_IDLE_SWEEP_INTERVAL_MS)).unref();
  }

  listen(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  list({ before, limit }: { before?: SessionListCursor; limit?: number }): SessionSummary[] {
    const result: SessionSummary[] = [];
    let bytes = 2; // The result's array brackets.
    for (const stored of this.store.list(before)) {
      const summary = this.sessions.get(stored.id)?.summary ?? stored;
      bytes += Buffer.byteLength(JSON.stringify(summary)) + (result.length ? 1 : 0);
      if (bytes > SESSION_LIST_BYTE_BUDGET) {
        if (limit === undefined && before === undefined) {
          throw new RpcError(rpcError.invalidParams, "Session list exceeds one response. Use limit and before to page it.");
        }
        break;
      }
      result.push(summary);
      if (result.length === limit) break;
    }
    return result;
  }

  async create({ sessionId, provider, cwd: directory, ...settings }: ChatSettings & {
    sessionId?: string; provider: string; cwd: string;
  }): Promise<SessionSummary> {
    this.registry.get(provider);
    const cwd = await existingDirectory(directory);
    const existing = () => {
      const summary = sessionId && (this.sessions.get(sessionId)?.summary ?? this.store.get(sessionId)?.summary);
      if (!summary) return;
      if (summary.provider !== provider || summary.cwd !== cwd) {
        throw new RpcError(rpcError.conflict, "Session ID belongs to another provider or directory");
      }
      return summary;
    };
    let previous = existing();
    if (previous) return previous;
    if (Object.keys(settings).length) {
      validateControls(await this.registry.details(provider), settings);
      previous = existing();
      if (previous) return previous;
    }
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    const now = new Date().toISOString();
    const session: SessionSummary = {
      ...settings, provider, cwd, id: sessionId ?? randomUUID(), status: "idle", turnId: null, createdAt: now, updatedAt: now,
    };
    this.store.create(session);
    return session;
  }

  async configure(id: string, settings: ChatSettings) {
    const provider = this.get(id).summary.provider;
    const details = await this.registry.details(provider);
    const session = this.get(id);
    validateControls(details, settings, session.summary);
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    const event = this.event(session, { type: "session.settings", settings });
    const summary = { ...session.summary, ...settings, updatedAt: event.at };
    this.store.record(summary, [event], event.sequence);
    session.summary = summary;
    this.publish(session, event);
    return summary;
  }

  snapshot(id: string): SessionSnapshot {
    const session = this.get(id);
    const active = session.active;
    return {
      session: session.summary,
      sequence: session.sequence,
      ...this.store.history(id),
      partialMessages: active ? [...active.partial].map(([itemId, partial]) =>
        ({ turnId: active.id, itemId, ...partial })) : [],
      pendingRequests: active ? [...active.pending.values()].map(({ request }) => request) : [],
      ...(active?.outputTruncated ? { outputTruncated: true } : {}),
      ...(active?.settlementPending ? { settlementPending: true } : {}),
    };
  }

  history(id: string, before?: number, limit?: number) {
    this.get(id);
    return this.store.history(id, before, limit);
  }

  async commands(scope: { sessionId: string } | { provider: string; cwd: string }): Promise<ProviderCommand[]> {
    if ("sessionId" in scope) {
      const session = this.get(scope.sessionId);
      const { provider, cwd } = session.summary;
      const runtime = session.runtime;
      return (runtime && !runtime.closed && !session.releasing ? await runtime.commands?.() : undefined) ??
        await this.registry.get(provider).commands?.(cwd) ?? [];
    }
    const provider = this.registry.get(scope.provider);
    const cwd = await existingDirectory(scope.cwd);
    return await provider.commands?.(cwd) ?? [];
  }

  send(id: string, clientMessageId: string, text: string, literal?: true): { turnId: string } {
    return this.admit(id, clientMessageId, text, literal ? { literal } : undefined);
  }

  command(id: string, clientMessageId: string, commandId: string, args: string): { turnId: string } {
    if (!/^[a-z\d][a-z\d_:-]{0,79}$/i.test(commandId)) {
      throw new RpcError(rpcError.invalidParams, "Invalid provider command ID");
    }
    const text = args ? `/${commandId} ${args}` : `/${commandId}`;
    return this.admit(id, clientMessageId, text, { command: { id: commandId, args } });
  }

  private admit(id: string, clientMessageId: string, text: string, mode?: SendMode): { turnId: string } {
    const session = this.get(id);
    const digest = createHash("sha256").update(text).digest("hex");
    const promptHash = mode ? `${"command" in mode ? "command" : "literal"}:${digest}` : digest;
    const receipt = this.store.receipt(id, clientMessageId);
    if (receipt) {
      if (receipt.prompt_hash !== promptHash) {
        throw new RpcError(rpcError.conflict, "clientMessageId already belongs to a different prompt");
      }
      return { turnId: receipt.turn_id };
    }
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    if (session.runtimeRetirementFailed) {
      throw new RpcError(rpcError.unavailable, "Provider shutdown is unconfirmed. Close the session before retrying");
    }
    if (session.closing || session.summary.status === "closed") {
      throw new RpcError(rpcError.conflict, "Session must be idle to accept a prompt");
    }
    const previous = session.active;
    if (previous?.settlement && previous.settlementPending) {
      try {
        this.commitSettlement(session, previous, previous.settlement);
      } catch {
        throw new RpcError(rpcError.unavailable, "Previous turn is waiting for durable storage");
      }
    }
    if (session.active) throw new RpcError(rpcError.conflict, "Session must be idle to accept a prompt");

    const turn: ActiveTurn = {
      settings: session.summary, id: randomUUID(), cancelled: false, controller: new AbortController(),
      partial: new Map(), runningTools: new Map(), textLength: 0, pending: new Map(),
      forcedResult: Promise.withResolvers(),
    };
    const status = this.event(session, { type: "session.status", status: "running", turnId: turn.id });
    const user = this.event(session, { type: "message.user", turnId: turn.id, text }, status.sequence + 1);
    const summary = { ...session.summary, status: "running" as const, turnId: turn.id, updatedAt: user.at };
    this.store.record(summary, [status, user], user.sequence, {
      receipt: { clientMessageId, turnId: turn.id, promptHash },
    });
    session.summary = summary;
    session.idleSince = undefined;
    session.active = turn;
    this.publish(session, status, user);
    turn.done = this.run(session, turn, text, mode).catch((error: unknown) => {
      // A failed store write is unexpected and should be visible to the operator.
      console.error("Unable to settle turn:", errorMessage(error));
    });
    return { turnId: turn.id };
  }

  interrupt(id: string, turnId: string): { accepted: boolean } {
    const session = this.get(id);
    const turn = session.active;
    if (!turn || turn.id !== turnId || turn.cancelled || turn.settlement) return { accepted: false };
    turn.cancelled = true;
    const runtime = turn.runtime;
    if (runtime) {
      // A control acknowledgement can precede a missing terminal event. Keep
      // ownership until the turn settles or the exact runtime is retired.
      const retire = () => { void this.retireInterruptedRuntime(session, turn, runtime); };
      turn.interruptTimer = setTimeout(retire, this.timing.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS);
      void runtime.interrupt().catch(retire);
    }
    turn.controller.abort();
    return { accepted: true };
  }

  respond(id: string, requestId: string, response: InteractionResponse): void {
    const pending = this.get(id).active?.pending.get(requestId);
    if (!pending) throw new RpcError(rpcError.notFound, "Request is no longer pending");
    const { request } = pending;
    if (!("cancel" in response)) {
      if (request.kind === "approval" && (!("choice" in response) ||
        !request.choices.some(({ id: choice }) => response.choice === choice))) {
        throw new RpcError(rpcError.invalidParams, "Choose one of the offered approval options");
      }
      if (request.kind === "question" && (!("answers" in response) || !validAnswers(request, response.answers))) {
        throw new RpcError(rpcError.invalidParams, "Answer each question with a supported value");
      }
    }
    pending.resolve(response);
  }

  async close(id: string): Promise<SessionSummary> {
    const session = this.get(id);
    if (session.summary.status === "closed") return session.summary;
    session.closing ??= this.closeRuntime(session)
      .then(() => this.status(session, "closed", null))
      .finally(() => { session.closing = undefined; });
    await session.closing;
    return session.summary;
  }

  reopen(id: string): SessionSummary {
    const session = this.get(id);
    if (this.stopping || session.closing) throw new RpcError(rpcError.conflict, "Session is closing");
    if (session.summary.status === "closed") this.status(session, "idle", null);
    return session.summary;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.idleTimer);
    await Promise.allSettled([...this.sessions.values()].map(
      (session) => session.closing ?? this.closeRuntime(session),
    ));
  }

  private sweepIdle(timeoutMs: number): void {
    const cutoff = performance.now() - timeoutMs;
    for (const session of this.sessions.values()) {
      const { runtime, idleSince } = session;
      if (!runtime && !session.active && !session.opening && !session.closing && !session.releasing && !session.runtimeRetirementFailed) {
        this.sessions.delete(session.summary.id);
        continue;
      }
      if (!runtime || idleSince === undefined || idleSince > cutoff || session.probingIdle ||
        !this.ownsIdleRuntime(session, runtime, idleSince)) continue;
      void this.checkIdleRuntime(session, runtime, idleSince);
    }
  }

  private ownsIdleRuntime(session: ManagedSession, runtime: ProviderSession, idleSince: number): boolean {
    return !this.stopping && session.runtime === runtime && session.idleSince === idleSince &&
      session.summary.status === "idle" && !session.active && !session.closing && !session.opening &&
      !session.releasing && !session.runtimeRetirementFailed;
  }

  private async checkIdleRuntime(session: ManagedSession, runtime: ProviderSession, idleSince: number): Promise<void> {
    session.probingIdle = true;
    try {
      const releasable = runtime.closed || await runtime.canReleaseIdle?.();
      // The provider check can overlap a prompt. Recheck the exact runtime and
      // idle generation before claiming shutdown, as in Paseo's lifecycle.
      if (releasable === true && this.ownsIdleRuntime(session, runtime, idleSince)) {
        await this.releaseRuntime(session, runtime);
      }
    } catch (error) {
      if (session.runtimeRetirementFailed) console.error("Unable to release idle provider:", errorMessage(error));
    } finally {
      session.probingIdle = false;
    }
  }

  private releaseRuntime(session: ManagedSession, runtime: ProviderSession): Promise<void> {
    return session.releasing ??= closeWithDeadline(runtime).then(
      () => {
        session.runtime = undefined;
        session.runtimeRetirementFailed = false;
      },
      (error: unknown) => {
        session.runtimeRetirementFailed = true;
        throw error;
      },
    ).finally(() => { session.releasing = undefined; });
  }

  private get(id: string): ManagedSession {
    const live = this.sessions.get(id);
    if (live) return live;
    const saved = this.store.get(id);
    if (!saved) throw new RpcError(rpcError.notFound, "Session does not exist");
    this.sessions.set(id, saved);
    return saved;
  }

  private async closeRuntime(session: ManagedSession): Promise<void> {
    const turn = session.active;
    if (turn && !turn.settlement) {
      turn.cancelled = true;
      turn.controller.abort();
    }
    if (turn?.runtime && !turn.settlement) {
      const result = await this.retireInterruptedRuntime(session, turn, turn.runtime);
      await this.awaitSettlement(session, turn);
      if (result?.outcome === "failed") throw new Error(result.error);
      return;
    }
    try {
      if (session.releasing) await session.releasing;
      else {
        const runtime = session.runtime ?? await session.opening;
        if (runtime) await this.releaseRuntime(session, runtime);
      }
    } finally {
      if (turn) await this.awaitSettlement(session, turn);
    }
  }

  private async awaitSettlement(session: ManagedSession, turn: ActiveTurn): Promise<void> {
    await turn.done;
    if (session.active === turn && turn.settlement) this.commitSettlement(session, turn, turn.settlement);
  }

  private retireInterruptedRuntime(
    session: ManagedSession, turn: ActiveTurn, runtime: ProviderSession,
  ): Promise<TurnResult> | undefined {
    if (session.active !== turn || turn.settlement || session.runtime !== runtime) return undefined;
    if (!turn.retirement) {
      turn.retirement = this.releaseRuntime(session, runtime).then<TurnResult, TurnResult>(
        () => ({ outcome: "interrupted" }),
        (error: unknown) => ({ outcome: "failed", error: `Unable to stop provider: ${errorMessage(error)}` }),
      );
      void turn.retirement.then(turn.forcedResult.resolve);
    }
    return turn.retirement;
  }

  private async run(session: ManagedSession, turn: ActiveTurn, text: string, mode?: SendMode): Promise<void> {
    let result: TurnResult;
    try {
      if (session.releasing) await session.releasing;
      if (session.runtime?.closed) await this.releaseRuntime(session, session.runtime);
      if (!turn.cancelled && !session.runtime) {
        const provider = this.registry.get(session.summary.provider);
        session.opening = provider.open({
          cwd: session.summary.cwd,
          onUsage: this.registry.usage(provider.id).observer(),
          model: turn.settings.model,
          nativeSessionId: session.nativeId,
        });
        try {
          session.runtime = await session.opening;
        } finally {
          session.opening = undefined;
        }
      }
      if (turn.cancelled) {
        result = { outcome: "interrupted" };
      } else {
        const runtime = session.runtime;
        if (!runtime) throw new Error("Provider runtime is unavailable");
        turn.runtime = runtime;
        const context: Parameters<ProviderSession["run"]>[1] = {
          settings: turn.settings,
          signal: turn.controller.signal,
          ...(mode && "literal" in mode ? mode : {}),
          saveSessionId: (nativeId) => {
            if (session.active !== turn || session.nativeId === nativeId) return;
            this.store.setNativeId(session.summary.id, nativeId);
            session.nativeId = nativeId;
          },
          update: (update) => this.update(session, turn, update),
          request: (interaction, signal) => this.request(session, turn, interaction, signal),
        };
        const command = mode && "command" in mode ? mode.command : undefined;
        const run = command
          ? runtime.runCommand?.(command.id, command.args, context) ??
            Promise.resolve<TurnResult>({ outcome: "failed", error: "This provider does not support that command." })
          : runtime.run(text, context);
        result = await Promise.race([run, turn.forcedResult.promise]);
        if (result.errorCode === "authentication_required" && !turn.cancelled) {
          this.registry.expireAuth(session.summary.provider);
          // Reopen with fresh credentials when the provider confirms release is safe.
          const releasable = await Promise.resolve().then(() => runtime.canReleaseIdle?.()).catch(() => false);
          if (releasable && !turn.cancelled) await this.releaseRuntime(session, runtime).catch(() => {});
        }
      }
    } catch (error) {
      if (turn.cancelled && turn.runtime) this.retireInterruptedRuntime(session, turn, turn.runtime);
      if (!turn.retirement && !session.runtimeRetirementFailed && session.runtime) {
        await this.releaseRuntime(session, session.runtime).catch(() => {});
      }
      result = { outcome: "failed", error: errorMessage(error) };
    }
    // The provider may emit its terminal event during shutdown. The next turn
    // must wait for retirement so it cannot reuse the process being stopped.
    await this.finish(session, turn, turn.retirement ? await turn.retirement : result);
  }

  private async finish(session: ManagedSession, turn: ActiveTurn, result: TurnResult): Promise<void> {
    clearTimeout(turn.interruptTimer);
    const terminal = turn.cancelled && !turn.retirement ? { outcome: "interrupted" as const } : result;
    turn.settlement = terminal;
    turn.controller.abort();
    const deadline = performance.now() + (this.timing.settlementRetryMs ?? SETTLEMENT_RETRY_MS);
    let retryMs = 25;
    while (session.active === turn) {
      try {
        this.commitSettlement(session, turn, terminal);
        return;
      } catch (error) {
        if (!turn.settlementPending) {
          turn.settlementPending = true;
          this.publish(session, this.event(session, { type: "turn.settlementPending", turnId: turn.id }));
        }
        if (!isDatabaseBusy(error) || this.stopping || performance.now() >= deadline) throw error;
        await delay(retryMs);
        retryMs = Math.min(retryMs * 2, 400);
      }
    }
  }

  private commitSettlement(session: ManagedSession, turn: ActiveTurn, terminal: TurnResult): void {
    let sequence = session.sequence;
    const messages = Array.from(turn.partial, ([itemId, partial]) =>
      this.assistantEvent(session, { turnId: turn.id, itemId, ...partial }, ++sequence));
    const tools = terminal.outcome === "completed" ? [] :
      this.terminalToolEvents(session, turn.id, turn.runningTools.values(), terminal.outcome, sequence);
    sequence += tools.length;
    const status = this.event(session, {
      type: "session.status", status: "idle", turnId: turn.id, ...terminal,
    }, sequence + 1);
    const summary = { ...session.summary, status: "idle" as const, turnId: null, updatedAt: status.at };
    // Commit final text, tool states and the terminal result before releasing turn ownership.
    this.store.record(summary, [...messages.map(historyMessage), ...tools, status], status.sequence, { failIfBusy: true });
    session.summary = summary;
    session.active = undefined;
    session.idleSince = performance.now();
    this.publish(session, ...messages, ...tools, status);
  }

  private terminalToolEvents(
    session: ManagedSession, turnId: string, tools: Iterable<ToolUpdate>, status: "failed" | "interrupted",
    sequence = session.sequence,
  ): SessionEvent[] {
    return Array.from(tools, ({ itemId, name, detail }) =>
      this.event(session, { type: "tool.updated", turnId, itemId, name, detail, status }, ++sequence));
  }

  private update(session: ManagedSession, turn: ActiveTurn, update: ProviderUpdate): void {
    if (session.active !== turn || turn.settlement) return;
    if (update.type === "message.completed") {
      this.completeMessage(session, turn, update.itemId);
      return;
    }
    if (update.type === "message.delta") {
      this.appendText(session, turn, update);
      return;
    }
    const event = this.event(session, { ...update, turnId: turn.id });
    this.store.record(session.summary, [event], event.sequence);
    if (update.status === "running") turn.runningTools.set(update.itemId, update);
    else turn.runningTools.delete(update.itemId);
    this.publish(session, event);
  }

  private appendText(
    session: ManagedSession, turn: ActiveTurn, update: Extract<ProviderUpdate, { type: "message.delta" }>,
  ): void {
    if (turn.outputTruncated) return;
    let delta = update.delta.slice(0, MAX_TURN_TEXT_CHARS - turn.textLength);
    const truncated = delta.length < update.delta.length;
    // If the limit falls inside a surrogate pair, keep only complete characters.
    if (truncated && /[\uD800-\uDBFF]$/.test(delta)) delta = delta.slice(0, -1);
    if (delta) {
      turn.textLength += delta.length;
      const event = this.event(session, { ...update, delta, turnId: turn.id });
      const partial = turn.partial.get(update.itemId);
      if (partial) partial.text += delta;
      else turn.partial.set(update.itemId, { text: delta, startSequence: event.sequence, startedAt: event.at });
      this.publish(session, event);
    }
    if (truncated) {
      const event = this.event(session, { type: "turn.outputTruncated", turnId: turn.id, limitChars: MAX_TURN_TEXT_CHARS });
      this.store.record(session.summary, [event], event.sequence);
      turn.outputTruncated = true;
      this.publish(session, event);
    }
  }

  private completeMessage(session: ManagedSession, turn: ActiveTurn, itemId: string): void {
    const partial = turn.partial.get(itemId);
    if (!partial) return;
    const event = this.assistantEvent(session, { turnId: turn.id, itemId, ...partial });
    this.store.record(session.summary, [historyMessage(event)], event.sequence);
    turn.partial.delete(itemId);
    this.publish(session, event);
  }

  private assistantEvent(session: ManagedSession, message: AssistantMessage, sequence?: number) {
    return this.event(session, { type: "message.assistant", ...message } as const, sequence);
  }

  private request(
    session: ManagedSession, turn: ActiveTurn, interaction: Interaction, signal?: AbortSignal,
  ): Promise<InteractionResponse> {
    if (session.active !== turn || turn.settlement || turn.controller.signal.aborted || signal?.aborted ||
      turn.pending.size >= MAX_PENDING_REQUESTS ||
      Buffer.byteLength(JSON.stringify(interaction)) > MAX_INTERACTION_BYTES) {
      return Promise.resolve({ cancel: true });
    }
    const request = { ...interaction, id: randomUUID(), turnId: turn.id };
    const lifecycle = turn.controller.signal;
    return new Promise((resolve) => {
      const settle = (response: InteractionResponse) => {
        if (!turn.pending.delete(request.id)) return;
        lifecycle.removeEventListener("abort", cancel);
        signal?.removeEventListener("abort", cancel);
        this.publish(session, this.event(session, { type: "request.closed", requestId: request.id }));
        if (!turn.pending.size) this.requestStatus(session, "running", turn.id);
        resolve(response);
      };
      const cancel = () => settle({ cancel: true });
      turn.pending.set(request.id, { request, resolve: settle });
      lifecycle.addEventListener("abort", cancel, { once: true });
      signal?.addEventListener("abort", cancel, { once: true });
      if (turn.pending.size === 1) this.requestStatus(session, "waiting", turn.id);
      this.publish(session, this.event(session, { type: "request.opened", request }));
    });
  }

  private requestStatus(session: ManagedSession, status: "running" | "waiting", turnId: string): void {
    // Pending approvals are process-local. Their status can always follow cancellation,
    // including during a storage outage. The accepted turn is already durable.
    const event = this.event(session, { type: "session.status", status, turnId });
    session.summary = { ...session.summary, status, updatedAt: event.at };
    this.publish(session, event);
  }

  private status(
    session: ManagedSession, status: SessionSummary["status"], turnId: string | null,
    result?: TurnResult, settledTurnId?: string, preceding: readonly SessionEvent[] = [],
  ): void {
    const sequence = (preceding.at(-1)?.sequence ?? session.sequence) + 1;
    const event = this.event(session, { type: "session.status", status, turnId: settledTurnId ?? turnId, ...result }, sequence);
    const summary = { ...session.summary, status, turnId, updatedAt: event.at };
    this.store.record(summary, [...preceding, event], event.sequence);
    session.summary = summary;
    this.publish(session, ...preceding, event);
  }

  private event<T extends SessionEventBody>(session: ManagedSession, body: T, sequence = session.sequence + 1) {
    return { ...body, sessionId: session.summary.id, sequence, at: new Date().toISOString() };
  }

  private publish(session: ManagedSession, ...events: SessionEvent[]): void {
    session.sequence = events.at(-1)?.sequence ?? session.sequence;
    for (const event of events) {
      for (const listener of this.listeners) listener(event);
    }
  }
}

function historyMessage(event: Extract<SessionEvent, { type: "message.assistant" }>): SessionEvent {
  return { ...event, sequence: event.startSequence, at: event.startedAt };
}

async function existingDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new RpcError(rpcError.invalidParams, "cwd must be an absolute directory");
  try {
    const directory = await realpath(path);
    if ((await stat(directory)).isDirectory()) return directory;
  } catch {}
  throw new RpcError(rpcError.invalidParams, "cwd must be an existing directory");
}

async function closeWithDeadline(runtime: ProviderSession): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Runtime did not confirm shutdown")), RUNTIME_CLOSE_TIMEOUT_MS);
    });
    await Promise.race([runtime.close(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function validAnswers(request: Extract<PendingRequest, { kind: "question" }>, answers: Record<string, string[]>): boolean {
  return Object.keys(answers).length === request.questions.length && request.questions.every((question) => {
    if (!Object.hasOwn(answers, question.id)) return false;
    const values = answers[question.id];
    return values && values.length > 0 && (question.multiple || values.length === 1) &&
      values.every((value) => value.trim() && (question.allowOther || !question.options?.length ||
        question.options.some(({ id }) => id === value)));
  });
}
