import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  rpcError, type Interaction, type InteractionResponse, type PendingRequest, type ProviderUpdate,
  type SessionEvent, type SessionEventBody, type SessionSnapshot, type SessionSummary, type ToolUpdate, type TurnOutcome,
} from "@unimux/protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ProviderSession } from "../providers/types.js";
import type { SessionStore, StoredSession } from "./store.js";

const MAX_TURN_TEXT_CHARS = 128 * 1024;
const MAX_PENDING_REQUESTS = 16;
const MAX_INTERACTION_BYTES = 32 * 1024;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000;
const RUNTIME_CLOSE_TIMEOUT_MS = 4000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_IDLE_SWEEP_INTERVAL_MS = 60_000;

type TurnResult = { outcome: TurnOutcome; error?: string };

export interface SessionTiming {
  interruptTimeoutMs?: number;
  idleTimeoutMs?: number;
}

interface PartialMessage {
  text: string;
  first: SessionEvent;
}

interface ActiveTurn {
  id: string;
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

  list(): SessionSummary[] {
    return this.store.list();
  }

  async create(config: { provider: string; cwd: string; model?: string }): Promise<SessionSummary> {
    this.registry.get(config.provider);
    if (!isAbsolute(config.cwd)) throw new RpcError(rpcError.invalidParams, "cwd must be an absolute directory");
    let cwd: string;
    try {
      cwd = await realpath(config.cwd);
      if (!(await stat(cwd)).isDirectory()) throw new Error("Not a directory");
    } catch {
      throw new RpcError(rpcError.invalidParams, "cwd must be an existing directory");
    }
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    const now = new Date().toISOString();
    const session: SessionSummary = {
      ...config, cwd, id: randomUUID(), status: "idle", turnId: null, createdAt: now, updatedAt: now,
    };
    this.store.create(session);
    return session;
  }

  snapshot(id: string): SessionSnapshot {
    const session = this.get(id);
    const active = session.active;
    return {
      session: session.summary,
      sequence: session.sequence,
      ...this.store.history(id),
      partialMessages: active ? [...active.partial].map(([itemId, { text }]) =>
        ({ turnId: active.id, itemId, text })) : [],
      pendingRequests: active ? [...active.pending.values()].map(({ request }) => request) : [],
      ...(active?.outputTruncated ? { outputTruncated: true } : {}),
    };
  }

  history(id: string, before?: number, limit?: number) {
    this.get(id);
    return this.store.history(id, before, limit);
  }

  send(id: string, clientMessageId: string, text: string): { turnId: string } {
    const session = this.get(id);
    const promptHash = createHash("sha256").update(text).digest("hex");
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
    if (session.active || session.closing || session.summary.status === "closed") {
      throw new RpcError(rpcError.conflict, "Session must be idle to accept a prompt");
    }

    const turn: ActiveTurn = {
      id: randomUUID(), cancelled: false, controller: new AbortController(),
      partial: new Map(), runningTools: new Map(), textLength: 0, pending: new Map(),
      forcedResult: Promise.withResolvers(),
    };
    const status = this.event(session, { type: "session.status", status: "running", turnId: turn.id });
    const user = this.event(session, { type: "message.user", turnId: turn.id, text });
    const summary = { ...session.summary, status: "running" as const, turnId: turn.id, updatedAt: user.at };
    this.store.record(summary, [status, user], session.sequence, { clientMessageId, turnId: turn.id, promptHash });
    session.summary = summary;
    session.idleSince = undefined;
    session.active = turn;
    this.publish(status);
    this.publish(user);
    turn.done = this.run(session, turn, text).catch((error: unknown) => {
      // A failed store write is unexpected and should be visible to the operator.
      console.error("Unable to settle turn:", errorMessage(error));
    });
    return { turnId: turn.id };
  }

  interrupt(id: string, turnId: string): { accepted: boolean } {
    const session = this.get(id);
    const turn = session.active;
    if (!turn || turn.id !== turnId || turn.cancelled) return { accepted: false };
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
      if (!runtime || idleSince === undefined || idleSince > cutoff || session.probingIdle ||
        !this.ownsIdleRuntime(session, runtime, idleSince)) continue;
      void this.checkIdleRuntime(session, runtime, idleSince);
    }
  }

  private ownsIdleRuntime(session: ManagedSession, runtime: ProviderSession, idleSince: number): boolean {
    return !this.stopping && session.runtime === runtime && session.idleSince === idleSince &&
      session.summary.status === "idle" && !session.active && !session.closing && !session.opening &&
      !session.releasing && !session.runtimeRetirementFailed && !!session.nativeId;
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
    if (turn) {
      turn.cancelled = true;
      turn.controller.abort();
    }
    if (turn?.runtime) {
      const result = await this.retireInterruptedRuntime(session, turn, turn.runtime);
      await turn.done;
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
      await turn?.done;
    }
  }

  private retireInterruptedRuntime(
    session: ManagedSession, turn: ActiveTurn, runtime: ProviderSession,
  ): Promise<TurnResult> | undefined {
    if (session.active !== turn || session.runtime !== runtime) return undefined;
    if (!turn.retirement) {
      turn.retirement = this.releaseRuntime(session, runtime).then<TurnResult, TurnResult>(
        () => ({ outcome: "interrupted" }),
        (error: unknown) => ({ outcome: "failed", error: `Unable to stop provider: ${errorMessage(error)}` }),
      );
      void turn.retirement.then(turn.forcedResult.resolve);
    }
    return turn.retirement;
  }

  private async run(session: ManagedSession, turn: ActiveTurn, text: string): Promise<void> {
    let result: TurnResult;
    try {
      if (session.releasing) await session.releasing;
      if (session.runtime?.closed) await this.releaseRuntime(session, session.runtime);
      if (turn.cancelled) {
        this.finish(session, turn, { outcome: "interrupted" });
        return;
      }
      if (!session.runtime) {
        const provider = this.registry.get(session.summary.provider);
        session.opening = provider.open({
          cwd: session.summary.cwd,
          model: session.summary.model,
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
        turn.runtime = session.runtime;
        const run = turn.runtime.run(text, {
          signal: turn.controller.signal,
          saveSessionId: (nativeId) => {
            if (session.active !== turn || session.nativeId === nativeId) return;
            this.store.setNativeId(session.summary.id, nativeId);
            session.nativeId = nativeId;
          },
          update: (update) => this.update(session, turn, update),
          request: (interaction, signal) => this.request(session, turn, interaction, signal),
        });
        result = await Promise.race([run, turn.forcedResult.promise]);
      }
    } catch (error) {
      if (!turn.retirement && !session.runtimeRetirementFailed && session.runtime) {
        await this.releaseRuntime(session, session.runtime).catch(() => {});
      }
      result = { outcome: "failed", error: errorMessage(error) };
    }
    // The provider may emit its terminal event during shutdown. The next turn
    // must wait for retirement so it cannot reuse the process being stopped.
    this.finish(session, turn, turn.retirement ? await turn.retirement : result);
  }

  private finish(session: ManagedSession, turn: ActiveTurn, result: TurnResult): void {
    clearTimeout(turn.interruptTimer);
    turn.controller.abort();
    for (const itemId of turn.partial.keys()) this.completeMessage(session, turn, itemId);
    session.active = undefined;
    session.idleSince = performance.now();
    const terminal = turn.cancelled && !turn.retirement ? { outcome: "interrupted" as const } : result;
    // Like T3 Code, settle unfinished foreground tools with their interrupted
    // or failed turn. Persist them atomically with the turn's terminal status.
    const tools = terminal.outcome === "completed" ? [] :
      this.terminalToolEvents(session, turn.id, turn.runningTools.values(), terminal.outcome);
    this.status(session, "idle", null, terminal, turn.id, tools);
  }

  private terminalToolEvents(
    session: ManagedSession, turnId: string, tools: Iterable<ToolUpdate>, status: "failed" | "interrupted",
  ): SessionEvent[] {
    return Array.from(tools, ({ itemId, name, detail }) =>
      this.event(session, { type: "tool.updated", turnId, itemId, name, detail, status }));
  }

  private update(session: ManagedSession, turn: ActiveTurn, update: ProviderUpdate): void {
    if (session.active !== turn) return;
    if (update.type === "message.completed") {
      this.completeMessage(session, turn, update.itemId);
      return;
    }
    if (update.type === "message.delta") {
      this.appendText(session, turn, update);
      return;
    }
    const event = this.event(session, { ...update, turnId: turn.id });
    this.store.record(session.summary, [event], session.sequence);
    if (update.status === "running") turn.runningTools.set(update.itemId, update);
    else turn.runningTools.delete(update.itemId);
    this.publish(event);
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
      else turn.partial.set(update.itemId, { text: delta, first: event });
      this.publish(event);
    }
    if (truncated) {
      turn.outputTruncated = true;
      const event = this.event(session, { type: "turn.outputTruncated", turnId: turn.id, limitChars: MAX_TURN_TEXT_CHARS });
      this.store.record(session.summary, [event], session.sequence);
      this.publish(event);
    }
  }

  private completeMessage(session: ManagedSession, turn: ActiveTurn, itemId: string): void {
    const partial = turn.partial.get(itemId);
    if (!partial) return;
    const event = this.event(session, { type: "message.assistant", turnId: turn.id, itemId, text: partial.text });
    const history = { ...event, sequence: partial.first.sequence, at: partial.first.at };
    this.store.record(session.summary, [history], session.sequence);
    turn.partial.delete(itemId);
    this.publish(event);
  }

  private request(
    session: ManagedSession, turn: ActiveTurn, interaction: Interaction, signal?: AbortSignal,
  ): Promise<InteractionResponse> {
    if (session.active !== turn || turn.controller.signal.aborted || signal?.aborted ||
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
        this.publish(this.event(session, { type: "request.closed", requestId: request.id }));
        if (!turn.pending.size && !lifecycle.aborted) this.status(session, "running", turn.id);
        resolve(response);
      };
      const cancel = () => settle({ cancel: true });
      turn.pending.set(request.id, { request, resolve: settle });
      lifecycle.addEventListener("abort", cancel, { once: true });
      signal?.addEventListener("abort", cancel, { once: true });
      if (turn.pending.size === 1) this.status(session, "waiting", turn.id);
      this.publish(this.event(session, { type: "request.opened", request }));
    });
  }

  private status(
    session: ManagedSession, status: SessionSummary["status"], turnId: string | null,
    result?: TurnResult, settledTurnId?: string, preceding: readonly SessionEvent[] = [],
  ): void {
    const event = this.event(session, { type: "session.status", status, turnId: settledTurnId ?? turnId, ...result });
    const summary = { ...session.summary, status, turnId, updatedAt: event.at };
    this.store.record(summary, [...preceding, event], session.sequence);
    session.summary = summary;
    for (const item of preceding) this.publish(item);
    this.publish(event);
  }

  private event(session: ManagedSession, body: SessionEventBody): SessionEvent {
    return { ...body, sessionId: session.summary.id, sequence: ++session.sequence, at: new Date().toISOString() };
  }

  private publish(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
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
