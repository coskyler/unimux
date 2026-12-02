import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  conversationActivity, mergeConversationItems, MAX_OUTPUT_BUFFER_BYTES, normalizeWebCitations, rpcError, mergeActivity, appendActivityDelta, boundActivityDelta, type Attachment, type Delivery, type QueuedMessage, validForm, type ChatSettings, type AssistantMessage, type Interaction, type InteractionResponse, type PendingRequest,
  type ProviderCommand, type ProviderDetails, type ProviderUpdate, type SessionEvent, type SessionEventBody, type SessionListCursor,
  type SessionSnapshot, type SessionSummary, type SteeringDelivery, type ActivityUpdate, type ActiveTurnView, type TurnOutcome, type TurnResult, type InteractionResolution,
} from "@unimux/agent-protocol";
import { errorMessage, RpcError } from "../errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { AttachmentStore } from "./attachments.js";
import { SteeringRejected, type ProviderSession, type ResolvedAttachment } from "../providers/types.js";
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
const MAX_PENDING_REQUESTS = 32;
const MAX_QUEUE = 16;
const MAX_QUEUE_BYTES = 512 * 1024;
const MAX_PENDING_BYTES = 768 * 1024;
const MAX_INTERACTION_BYTES = 64 * 1024;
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

interface ActiveTurn {
  id: string;
  settings: ChatSettings;
  cancelled: boolean;
  controller: AbortController;
  startedAt: string;
  phase: ActiveTurnView["phase"];
  textLength: number;
  steering: Map<string, { steering:SteeringDelivery; dispatched?: true }>;
  steerTail: Promise<void>;
  outputTruncated?: true;
  done?: Promise<void>;
  images?: Set<Promise<void>>;
  imageCount?: number;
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
  pending?: Map<string, { request: PendingRequest; resolve(response: InteractionResponse): void }>;
  runtimeLifetime?: AbortController;
  drainWhenIdle?: boolean;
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
    private readonly attachments?: AttachmentStore,
  ) {
    store.recoverSteering();
    store.recoverInteractions();
    for (const session of store.unfinished()) {
      const turnId = session.summary.turnId;
      if (!turnId) continue;
      const tools = this.terminalActivityEvents(session, turnId, store.runningActivities(session.summary.id, turnId), "interrupted");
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
    const page = this.store.history(id);
    return {
      session: session.summary,
      sequence: session.sequence,
      ...page,
      timeline: mergeConversationItems(page.timeline, this.store.activeItems(id)),
      pendingRequests: this.store.pendingRequests(id),
      ...(active && { activeTurn: { id: active.id, startedAt: active.startedAt, phase: active.phase } }),
      queued: this.store.queued(id),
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

  readAttachment(sessionId:string,attachmentId:string,offset:number) {
    this.get(sessionId);
    const attachment = this.store.attachment(sessionId,attachmentId);
    if (!attachment || !this.attachments) throw new RpcError(rpcError.notFound,"Attachment is not in this conversation");
    return this.attachments.read(attachment,offset);
  }

  stageAttachment(path: string) {
    if (!this.attachments) throw new RpcError(rpcError.unavailable, "Attachments are unavailable");
    return this.attachments.stage(path);
  }

  send(id: string, clientMessageId: string, text: string, literal?: true, attachments?: Attachment[], delivery?: Delivery, expectedTurnId?: string) {
    return this.admit(id, clientMessageId, text, literal ? { literal } : undefined, attachments, delivery, expectedTurnId);
  }

  command(id: string, clientMessageId: string, commandId: string, args: string, delivery?: "queue", attachments?: Attachment[]) {
    if (!/^[a-z\d][a-z\d_:-]{0,79}$/i.test(commandId)) {
      throw new RpcError(rpcError.invalidParams, "Invalid provider command ID");
    }
    const text = args ? `/${commandId} ${args}` : `/${commandId}`;
    return this.admit(id, clientMessageId, text, { command: { id: commandId, args } }, attachments, delivery);
  }

  private async resolveAttachments(provider: string, attachments?: Attachment[]): Promise<ResolvedAttachment[]> {
    if (!attachments?.length) return [];
    const supported = this.registry.get(provider).capabilities?.attachmentMimeTypes ?? [];
    if (!this.attachments || attachments.some(file => !supported.includes(file.mimeType))) {
      throw new RpcError(rpcError.invalidParams, "This provider does not support the selected attachments");
    }
    return this.attachments.resolve(attachments);
  }

  private async admit(id: string, clientMessageId: string, text: string, mode?: SendMode, attachments?: Attachment[], delivery?: Delivery, expectedTurnId?: string): Promise<{ turnId: string }> {
    // The provider is immutable; do not retain an evictable ManagedSession across I/O.
    const provider = this.get(id).summary.provider;
    const digest = createHash("sha256").update(text);
    if (attachments?.length) digest.update(JSON.stringify(attachments));
    const hash = digest.digest("hex");
    const inputHash = mode ? `${"command" in mode ? "command" : "literal"}:${hash}` : hash;
    // Ordinary prompts keep their existing receipt identity; a steer also binds its target generation.
    const promptHash = delivery === "steer" ? `steer:${expectedTurnId}:${inputHash}` : delivery ? `${delivery}:${inputHash}` : inputHash;
    const receipt = () => {
      const previous = this.store.receipt(id, clientMessageId);
      if (previous && previous.prompt_hash !== promptHash) {
        throw new RpcError(rpcError.conflict, "clientMessageId already belongs to a different prompt");
      }
      return previous && { turnId: previous.turn_id };
    };
    const already = receipt();
    if (already) return already;
    const resolved = attachments?.length ? await this.resolveAttachments(provider, attachments) : [];
    // Admission from here to the first native send is synchronous. Reacquire the authoritative session.
    const session = this.get(id);
    const repeated = receipt();
    if (repeated) return repeated;
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    if (session.runtimeRetirementFailed) {
      throw new RpcError(rpcError.unavailable, "Provider shutdown is unconfirmed. Close the session before retrying");
    }
    if (session.closing || session.summary.status === "closed") {
      throw new RpcError(rpcError.conflict, "Session must be open to accept a prompt");
    }
    const previous = session.active;
    if (previous?.settlement && previous.settlementPending) {
      try { this.commitSettlement(session, previous, previous.settlement); }
      catch { throw new RpcError(rpcError.unavailable, "Previous turn is waiting for durable storage"); }
    }
    const active = session.active;
    if (delivery === "steer") {
      if (!active || active.id !== expectedTurnId) throw new RpcError(rpcError.conflict, "The intended turn is no longer active; send a new message");
      const runtime = active.runtime;
      const steer = runtime?.steer?.bind(runtime);
      if (!runtime || !steer || active.cancelled || active.settlement || (mode && "command" in mode)) {
        throw new RpcError(rpcError.conflict, "This turn cannot be steered right now; queue a follow-up instead");
      }
      const steering: SteeringDelivery = { status: "pending" };
      const message = this.event(session, { type: "message.user", turnId: active.id, clientMessageId, text, attachments, steering });
      this.store.record(session.summary, [message], message.sequence, { receipt: { clientMessageId, turnId: active.id, promptHash } });
      active.steering.set(clientMessageId, { steering });
      this.publish(session, message);
      const report = (delivery: SteeringDelivery) => this.reportSteering(session, active, clientMessageId, delivery);
      // Serialize native handoff, not model execution. A later text-only steer must
      // not overtake an earlier steer whose attachment conversion is asynchronous.
      active.steerTail = active.steerTail.then(async () => {
        if (session.active !== active || active.settlement) return;
        if (active.cancelled || active.runtime !== runtime || session.runtime !== runtime) {
          report({ status: "rejected", detail: "The intended turn stopped before the message was submitted." });
          return;
        }
        const pending = active.steering.get(clientMessageId);
        if (!pending) return;
        pending.dispatched = true;
        try {
          await steer(text, { clientMessageId, attachments: resolved, report, ...(mode && "literal" in mode ? mode : {}) });
        } catch (error) {
          report({ status: error instanceof SteeringRejected ? "rejected" : "uncertain", detail: errorMessage(error) });
        }
      }).catch(error => console.error("Unable to record steering outcome:", errorMessage(error)));
      return { turnId: active.id };
    }
    const item: QueuedMessage = { clientMessageId, turnId: randomUUID(), text, ...(mode ?? {}), ...(attachments?.length ? { attachments } : {}) };
    if (active || session.pending?.size || this.store.queued(id).length) {
      if (delivery !== "queue") throw new RpcError(rpcError.conflict, "Session must be idle to accept a prompt");
      const queued = this.store.queued(id);
      if (queued.length >= MAX_QUEUE || Buffer.byteLength(JSON.stringify([...queued, item])) > MAX_QUEUE_BYTES) throw new RpcError(rpcError.conflict, "Follow-up queue is full");
      const event = this.event(session, { type: "queue.changed", queued: [...queued, item] });
      this.store.record(session.summary, [], event.sequence, { enqueue: item, receipt: { clientMessageId, turnId: item.turnId, promptHash } });
      this.publish(session, event);
      if (session.active || session.pending?.size) session.drainWhenIdle = true;
      return { turnId: item.turnId };
    }
    this.startTurn(session, item, resolved, promptHash);
    return { turnId: item.turnId };
  }

  private startTurn(session: ManagedSession, item: QueuedMessage, attachments: ResolvedAttachment[], promptHash?: string) {
    const { clientMessageId, turnId, text } = item;
    const startedAt = new Date().toISOString();
    const turn: ActiveTurn = {
      startedAt, phase: "starting",
      settings: session.summary, id: turnId, cancelled: false, controller: new AbortController(),
      textLength: 0, steering: new Map(), steerTail: Promise.resolve(),
      forcedResult: Promise.withResolvers(),
    };
    const status = this.event(session, { type: "session.status", status: "running", turnId, startedAt });
    const user = this.event(session, { type: "message.user", turnId, clientMessageId, text, attachments: item.attachments }, status.sequence + 1);
    const queue = promptHash === undefined ? this.event(session, { type: "queue.changed", queued: this.store.queued(session.summary.id).filter(entry => entry.clientMessageId !== clientMessageId) }, user.sequence + 1) : undefined;
    const summary = { ...session.summary, status: "running" as const, turnId, updatedAt: user.at };
    this.store.record(summary, [status, user], queue?.sequence ?? user.sequence, promptHash === undefined ?
      { dequeue: clientMessageId } : { receipt: { clientMessageId, turnId, promptHash } });
    session.summary = summary;
    session.idleSince = undefined;
    session.active = turn;
    session.drainWhenIdle = false;
    this.publish(session, status, user, ...(queue ? [queue] : []));
    const mode = item.command ? { command: item.command } : item.literal ? { literal: item.literal } : undefined;
    turn.done = this.run(session, turn, text, mode, attachments).catch((error: unknown) => {
      console.error("Unable to settle turn:", errorMessage(error));
    });
  }

  removeQueued(id: string, clientMessageId: string) {
    const session = this.get(id);
    const queued = this.store.queued(id);
    if (!queued.some(item => item.clientMessageId === clientMessageId)) return;
    const event = this.event(session, { type: "queue.changed", queued: queued.filter(item => item.clientMessageId !== clientMessageId) });
    this.store.record(session.summary, [], event.sequence, { dequeue: clientMessageId });
    this.publish(session, event);
  }

  async startQueued(id: string) {
    const before = this.get(id);
    if (!this.canStartQueue(before)) return;
    const item = this.store.queued(id)[0];
    if (!item) return;
    const attachments = await this.resolveAttachments(before.summary.provider, item.attachments);
    const session = this.get(id);
    if (!this.canStartQueue(session) || this.store.queued(id)[0]?.clientMessageId !== item.clientMessageId) return;
    this.startTurn(session, item, attachments);
  }

  private canStartQueue(session: ManagedSession) {
    return !this.stopping && !session.active && !session.pending?.size && !session.closing && !session.runtimeRetirementFailed && session.summary.status === "idle";
  }

  private reportSteering(session: ManagedSession, turn: ActiveTurn, clientMessageId: string, steering: SteeringDelivery) {
    const record = turn.steering.get(clientMessageId);
    if (session.active !== turn || turn.settlement || !record) return;
    const previous = record.steering.status;
    if (previous === "applied" || previous === "rejected" || previous === steering.status || steering.status === "pending" ||
        (previous === "uncertain" && steering.status !== "applied" && steering.status !== "rejected")) return;
    steering = { ...steering, ...(steering.detail && { detail: steering.detail.slice(0, 4000) }) };
    const event = this.event(session, { type: "message.delivery", turnId: turn.id, clientMessageId, steering });
    this.store.record(session.summary, [event], event.sequence);
    record.steering = steering;
    if (steering.status === "applied" || steering.status === "rejected") turn.steering.delete(clientMessageId);
    this.publish(session, event);
  }

  interrupt(id: string, turnId: string): { accepted: boolean } {
    const session = this.get(id);
    const turn = session.active;
    if (!turn || turn.id !== turnId || turn.cancelled || turn.settlement) return { accepted: false };
    turn.cancelled = true;
    this.turnPhase(session, turn, "stopping");
    session.drainWhenIdle = false;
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

  async respond(id: string, requestId: string, response: InteractionResponse): Promise<void> {
    const session = this.get(id);
    const pending = session.pending?.get(requestId);
    const request = pending?.request ?? this.store.pendingRequests(id).find(request => request.id === requestId && request.responseMode === "message");
    if (!request) throw new RpcError(rpcError.notFound, "Request is no longer pending");
    if (!("cancel" in response)) {
      if (request.kind === "approval" && (!("choice" in response) ||
        !request.choices.some(({ id: choice }) => response.choice === choice))) {
        throw new RpcError(rpcError.invalidParams, "Choose one of the offered approval options");
      }
      if (request.kind === "link" && (!("choice" in response) || !["accept", "decline"].includes(response.choice))) {
        throw new RpcError(rpcError.invalidParams, "Choose whether to continue the link request");
      }
      if (request.kind === "form" && (!("choice" in response && response.choice === "decline") && (!("form" in response) || !validForm(request.fields, response.form) || (response.scope !== undefined && !request.approvalScopes?.includes(response.scope))))) {
        throw new RpcError(rpcError.invalidParams, "Enter valid form values");
      }
      if (request.kind === "question" && (!("answers" in response) || !validAnswers(request, response.answers))) {
        throw new RpcError(rpcError.invalidParams, "Answer each question with a supported value");
      }
    }
    if (pending) { pending.resolve(response); return; }
    if (request.kind !== "question") throw new RpcError(rpcError.invalidParams,"Unsupported message interaction");
    if ("answers" in response) {
      const text = "Answers to your questions:\n\n" + request.questions.map(question => question.prompt + "\n" +
        response.answers[question.id]!.map(answer => question.options?.find(option => option.id === answer)?.label ?? answer).join(", ")).join("\n\n");
      if (text.length > 64 * 1024) throw new RpcError(rpcError.invalidParams,"Answers exceed the message size limit");
      await this.send(id, `answer:${createHash("sha256").update(request.id).digest("hex")}`, text, true, undefined, "queue");
    }
    const current = this.get(id);
    if (!this.store.pendingRequests(id).some(request => request.id === requestId)) return;
    const event = this.event(current,{type:"request.closed",requestId,resolution:interactionResolution(request,response)});
    this.store.record(current.summary,[event],event.sequence);
    this.publish(current,event);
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
      !session.releasing && !session.runtimeRetirementFailed && !session.pending?.size;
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
    session.runtimeLifetime?.abort();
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
    session.drainWhenIdle = false;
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

  private async run(session: ManagedSession, turn: ActiveTurn, text: string, mode?: SendMode, attachments?: ResolvedAttachment[]): Promise<void> {
    let result: TurnResult;
    try {
      if (session.releasing) await session.releasing;
      if (session.runtime?.closed) await this.releaseRuntime(session, session.runtime);
      if (!turn.cancelled && !session.runtime) {
        const provider = this.registry.get(session.summary.provider);
        const lifetime = session.runtimeLifetime = new AbortController();
        session.opening = provider.open({
          cwd: session.summary.cwd,
          onUsage: this.registry.usage(provider.id).observer(),
          model: turn.settings.model,
          nativeSessionId: session.nativeId,
          request: (interaction, signal) => this.request(session, undefined, interaction, signal, lifetime.signal),
        });
        try {
          session.runtime = await session.opening;
        } catch (error) {
          lifetime.abort();
          throw error;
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
        this.turnPhase(session, turn, "running");
        const context: Parameters<ProviderSession["run"]>[1] = {
          settings: turn.settings,
          signal: turn.controller.signal,
          attachments,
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
    if (!turn.cancelled && turn.images?.size) await Promise.allSettled(turn.images);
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
    const messages = this.store.activeItems(session.summary.id).flatMap(item => item.type === "message.assistant" && item.turnId === turn.id && item.streaming
      ? [this.assistantEvent(session, {turnId:turn.id,itemId:item.itemId,text:item.text,startSequence:item.startSequence,startedAt:item.startedAt,phase:item.phase,delivery:item.delivery,interrupted:true}, ++sequence)] : []);
    const tools = this.terminalActivityEvents(session, turn.id, this.store.runningActivities(session.summary.id,turn.id),
      terminal.outcome === "completed" ? "unconfirmed" : terminal.outcome, sequence);
    sequence += tools.length;
    const deliveries = [...turn.steering.entries()].flatMap(([clientMessageId, record]) => {
      if (record.steering.status !== "pending" && record.steering.status !== "accepted") return [];
      const steering: SteeringDelivery = record.dispatched
        ? { status: "uncertain", detail: "The turn ended before the provider confirmed reading this message." }
        : { status: "rejected", detail: "The intended turn ended before the message was submitted." };
      return [{ clientMessageId, steering }];
    });
    const deliveryEvents = deliveries.map(({ clientMessageId, steering }) => this.event(session, { type: "message.delivery", turnId: turn.id, clientMessageId, steering }, ++sequence));
    const status = this.event(session, {
      type: "session.status", status: "idle", turnId: turn.id, startedAt: turn.startedAt, ...terminal,
    }, sequence + 1);
    const summary = { ...session.summary, status: "idle" as const, turnId: null, updatedAt: status.at };
    // Commit final text, tool states and the terminal result before releasing turn ownership.
    this.store.record(summary, [...messages, ...tools, ...deliveryEvents, status], status.sequence, { failIfBusy: true });
    session.summary = summary;
    session.active = undefined;
    session.idleSince = performance.now();
    this.publish(session, ...messages, ...tools, ...deliveryEvents, status);
    session.drainWhenIdle = terminal.outcome === "completed";
    if (session.pending?.size) this.refreshRequestStatus(session);
    this.drainQueue(session);
  }

  private turnPhase(session: ManagedSession, turn: ActiveTurn, phase: ActiveTurnView["phase"]): void {
    if (session.active !== turn || turn.phase === phase) return;
    turn.phase = phase;
    this.publish(session, this.event(session, { type: "turn.phase", turnId: turn.id, startedAt: turn.startedAt, phase }));
  }

  private terminalActivityEvents(
    session: ManagedSession, turnId: string, activities: Iterable<ActivityUpdate>, status: "failed" | "interrupted" | "unconfirmed",
    sequence = session.sequence,
  ): SessionEvent[] {
    return Array.from(activities, activity => this.event(session, { ...activity, turnId, status }, ++sequence));
  }

  private update(session: ManagedSession, turn: ActiveTurn, update: ProviderUpdate): void {
    if (session.active !== turn || turn.settlement) return;
    if (update.type === "image.output") {
      if ((turn.imageCount ?? 0) >= 8) return;
      turn.imageCount = (turn.imageCount ?? 0) + 1;
      const base = {type:"tool.updated" as const,category:"image" as const,itemId:update.itemId,name:update.name ?? "Image"};
      this.update(session,turn,{...base,status:"running"});
      const pending = turn.images ??= new Set();
      const task = Promise.resolve().then(async () => {
        if (!this.attachments) throw new Error("Image storage unavailable");
        const attachment = await this.attachments.image(update.source,update.name);
        this.update(session,turn,{...base,status:"completed",attachments:[attachment]});
      }).catch(() => this.update(session,turn,{...base,status:"failed",detail:"Image could not be saved"})).catch(error=>console.error("Image settlement failed:",errorMessage(error))).finally(()=>pending.delete(task));
      pending.add(task);
      return;
    }
    if (update.type === "question.asked") {
      if (this.store.pendingRequests(session.summary.id).length >= MAX_PENDING_REQUESTS ||
          Buffer.byteLength(JSON.stringify(update.questions)) > MAX_INTERACTION_BYTES) return;
      const request: PendingRequest = { kind: "question", questions: update.questions, responseMode: "message", turnId: turn.id, id: `async:${turn.id}:${update.itemId}` };
      if (request.id.length > 128) return;
      const previous = this.store.item(session.summary.id,`assistant:${turn.id}:${update.itemId}`);
      if (previous?.type === "request.opened") return;
      const event = this.event(session, { type: "request.opened", request });
      this.store.record(session.summary, [event], event.sequence);
      this.publish(session,event);
      return;
    }
    if (update.type === "message.completed") {
      this.completeMessage(session, turn, update);
      return;
    }
    if (update.type === "message.delta") {
      this.appendText(session, turn, update);
      return;
    }
    const item = this.store.item(session.summary.id,`activity:${turn.id}:${update.itemId}`);
    const previous = conversationActivity(item);
    if (update.type === "activity.delta") {
      if (!previous || previous.status !== "running" || !update.delta) return;
      const bounded = boundActivityDelta(previous, update);
      const next = appendActivityDelta(previous, bounded);
      if (next[update.channel] === previous[update.channel] && next.truncated === previous.truncated) return;
      const event = this.event(session, { ...bounded, turnId: turn.id });
      this.store.stage(event);
      this.publish(session, event);
      return;
    }
    const event = this.event(session, {
      ...mergeActivity(previous, update), turnId: turn.id,
      startSequence: previous?.startSequence ?? session.sequence + 1,
      startedAt: previous?.startedAt ?? new Date().toISOString(),
    });
    this.store.record(session.summary, [event], event.sequence);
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
      this.store.stage(event);
      this.publish(session, event);
    }
    if (truncated) this.markOutputTruncated(session,turn);
  }

  private markOutputTruncated(session: ManagedSession, turn: ActiveTurn) {
    if (turn.outputTruncated) return;
    const event = this.event(session,{type:"turn.outputTruncated",turnId:turn.id,limitChars:MAX_TURN_TEXT_CHARS});
    this.store.record(session.summary,[event],event.sequence);
    turn.outputTruncated=true;
    this.publish(session,event);
  }

  private completeMessage(session: ManagedSession, turn: ActiveTurn, update: Extract<ProviderUpdate,{type:"message.completed"}>): void {
    const { itemId, phase, delivery, attachments } = update;
    const id = `assistant:${turn.id}:${itemId}`;
    if (!this.store.item(session.summary.id,id) && update.text) this.appendText(session,turn,{type:"message.delta",itemId,delta:update.text,phase,delivery});
    const item = this.store.item(session.summary.id,id);
    const partial = item?.type === "message.assistant" && item.streaming ? item : undefined;
    if (item && !partial || !partial && !attachments?.length) return;
    let text = partial?.text ?? "";
    if (update.text !== undefined && !turn.outputTruncated) {
      const remaining = MAX_TURN_TEXT_CHARS - turn.textLength + text.length;
      const next = update.text.slice(0,remaining);
      const truncated = next.length < update.text.length;
      const bounded = truncated && /[\uD800-\uDBFF]$/.test(next) ? next.slice(0,-1) : next;
      turn.textLength += bounded.length - text.length;
      text = bounded;
      if (truncated) this.markOutputTruncated(session,turn);
    }
    const citations = update.citations && normalizeWebCitations(update.citations);
    const event = this.assistantEvent(session, {turnId:turn.id,itemId,text,startSequence:partial?.startSequence ?? session.sequence+1,startedAt:partial?.startedAt ?? new Date().toISOString(),
      phase:phase ?? partial?.phase,delivery:delivery ?? partial?.delivery,...(citations?.length && {citations}),...(attachments?.length && {attachments})});
    this.store.record(session.summary,[event],event.sequence);
    this.publish(session, event);
  }

  private assistantEvent(session: ManagedSession, message: AssistantMessage, sequence?: number) {
    return this.event(session, { type: "message.assistant", ...message } as const, sequence);
  }

  private request(
    session: ManagedSession, turn: ActiveTurn | undefined, interaction: Interaction, signal?: AbortSignal, runtimeSignal?: AbortSignal,
  ): Promise<InteractionResponse> {
    const lifecycle = turn?.controller.signal;
    if ((turn && (session.active !== turn || turn.settlement)) || lifecycle?.aborted || signal?.aborted || runtimeSignal?.aborted ||
      session.closing || this.stopping || (session.pending?.size ?? 0) >= MAX_PENDING_REQUESTS ||
      Buffer.byteLength(JSON.stringify(interaction)) > MAX_INTERACTION_BYTES ||
      Buffer.byteLength(JSON.stringify([...(session.pending?.values() ?? [])].map(entry => entry.request))) + Buffer.byteLength(JSON.stringify(interaction)) > MAX_PENDING_BYTES) return Promise.resolve({ cancel: true });
    const pending = session.pending ??= new Map();
    const request = { ...interaction, id: randomUUID(), turnId: turn?.id ?? null };
    return new Promise((resolve) => {
      const settle = (response: InteractionResponse) => {
        if (!pending.has(request.id)) return;
        const event = this.event(session, { type: "request.closed", requestId: request.id, resolution: interactionResolution(request,response) });
        try { this.store.record(session.summary,[event],event.sequence,{failIfBusy:true}); }
        catch (error) {
          // Native cancellation must not be held hostage by a database lock.
          if (!("cancel" in response)) throw error;
          try { this.store.stage(event); }
          catch (failure) { console.error("Unable to persist cancelled interaction:",errorMessage(failure)); }
        }
        pending.delete(request.id);
        for (const owner of [lifecycle, signal, runtimeSignal]) owner?.removeEventListener("abort", cancel);
        this.publish(session,event);
        this.refreshRequestStatus(session);
        resolve(response);
        this.drainQueue(session);
      };
      const cancel = () => settle({ cancel: true });
      const opened = this.event(session, {type:"request.opened",request});
      this.store.record(session.summary,[opened],opened.sequence);
      pending.set(request.id, { request, resolve: settle });
      for (const owner of [lifecycle, signal, runtimeSignal]) owner?.addEventListener("abort", cancel, { once: true });
      this.publish(session,opened);
      this.refreshRequestStatus(session);
    });
  }

  private drainQueue(session: ManagedSession) {
    if (!session.drainWhenIdle || session.active || session.pending?.size || this.stopping || session.closing || session.releasing) return;
    void this.startQueued(session.summary.id).catch(error => console.error("Unable to start queued message:", errorMessage(error)));
  }

  private refreshRequestStatus(session: ManagedSession) {
    if (session.summary.status === "closed") return;
    const foregroundWaiting = session.active && [...(session.pending?.values() ?? [])].some(({ request }) => request.turnId === session.active?.id);
    const status = session.active ? (foregroundWaiting ? "waiting" : "running") : session.pending?.size ? "waiting" : "idle";
    const turnId = session.active?.id ?? null;
    if (session.summary.status === status && session.summary.turnId === turnId) return;
    const event = this.event(session, { type: "session.status", status, turnId });
    session.summary = { ...session.summary, status, turnId, updatedAt: event.at };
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

function interactionResolution(request: PendingRequest,response: InteractionResponse): InteractionResolution {
  if ("cancel" in response) return {status:"cancelled"};
  if (request.kind === "form" || request.kind === "question" && request.questions.some(question => question.secret)) return {status:"answered",redacted:true};
  return {status:"answered",response};
}
