import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  holdsCompletion, isBackgroundActive, acceptsAttachmentType, attachmentKey, parseSlash, type BackgroundWork, mergeSettings, selectModel, validOption, conversationActivity, mergeConversationItems, normalizeWebCitations, rpcError, mergeActivity, type Attachment, type AttachmentInputs, type Delivery, type QueuedMessage, validForm, type ChatSettings, type AssistantMessage, type Interaction, type InteractionResponse, type PendingRequest,
  type ProviderCommand, type ProviderDetails, type ProviderUpdate, type SessionEvent, type SessionEventBody, type SessionListCursor, type SessionListEntry, type SessionWorkState,
  type SessionTelemetry, type SessionSnapshot, type SessionSummary, type SteeringDelivery, type ConversationItem, type ActiveTurnView, type TurnOutcome, type TurnResult, type InteractionResolution,
} from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../../../errors.js";
import { SessionTitles } from "./titles.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { isLocalCommand } from "../providers/commands.js";
import { conversationAttachment, type AttachmentStore } from "./attachments.js";
import { SteeringRejected, type ConnectionLease, type ProviderSession, type ToolResult, type ResolvedAttachment } from "../providers/types.js";
import { Telemetry } from "./telemetry.js";
import { isDatabaseBusy, type HistoryQuery, type SessionStore, type StoredSession } from "./store.js";

function validateControls(details: ProviderDetails, patch: ChatSettings, current: ChatSettings = {}): ChatSettings {
  const settings = mergeSettings(current, patch);
  const model = selectModel(details.models, settings.model);
  if (settings.model && !model) throw new RpcError(rpcError.invalidParams, `Unsupported model: ${settings.model}`);
  // The provider's advertised options are the authority, including policy constraints.
  const options = settings.options ?? {};
  for (const [id, value] of Object.entries(options)) {
    const option = model?.options.find(option => option.id === id);
    if (model && current.model === settings.model && !Object.hasOwn(patch.options ?? {}, id)) {
      // Repair saved controls one at a time. A disappeared control has no picker to clear it.
      if (!option) delete options[id];
      continue;
    }
    if (!option || !validOption(option, value)) throw new RpcError(rpcError.invalidParams, `Unsupported ${id}: ${value}`);
  }
  return settings;
}

function inputsFor(catalog: ProviderDetails | undefined, settings: ChatSettings) {
  return catalog && (selectModel(catalog.models, settings.model)?.attachments ?? catalog.capabilities?.attachments);
}

function validateAttachments(inputs: AttachmentInputs | undefined, files: ResolvedAttachment[]) {
  if (files.some(file => !acceptsAttachmentType(inputs, file.mimeType))) {
    throw new RpcError(rpcError.invalidParams, "This provider does not support the selected attachments");
  }
}

const DEFAULT_INTERRUPT_TIMEOUT_MS = 5000;
const RUNTIME_CLOSE_TIMEOUT_MS = 4000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_IDLE_SWEEP_INTERVAL_MS = 60_000;
const SETTLEMENT_RETRY_MS = 5000;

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
  liveRequest?: ChatSettings;
  attachmentInputs?: AttachmentInputs;
  cancelled: boolean;
  controller: AbortController;
  startedAt: string;
  phase: ActiveTurnView["phase"];
  steering: Map<string, { steering:SteeringDelivery; dispatched?: true }>;
  steerTail: Promise<void>;
  done?: Promise<void>;
  mediaTail?: Promise<void>;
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
  overlapping?: Set<ActiveTurn>;
  pending?: Map<string, { request: PendingRequest; resolve(response: InteractionResponse): void }>;
  runtimeLifetime?: AbortController;
  drainWhenIdle?: boolean;
  deferredTurnId?: string;
  hasRequests?: boolean;
  telemetry?: Telemetry;
  inspectors?: number;
  backgroundStops?: Set<string>;
  liveSettingsTail?: Promise<void>;
}

export class SessionManager {
  readonly titles: SessionTitles;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly queuePreflights = new Map<string, { pending: number }>();
  private readonly configuration = new Map<string, Promise<SessionSummary>>();
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private readonly listListeners = new Set<(entry: SessionListEntry) => void>();
  private stopping = false;
  private telemetryRevision = 0;
  private readonly idleTimer: NodeJS.Timeout;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly store: SessionStore,
    private readonly timing: SessionTiming = {},
    private readonly attachments?: AttachmentStore,
    private readonly instructions?: string,
    private readonly shellEnv?: Record<string, string>,
  ) {
    this.titles = new SessionTitles(registry, store);
    store.recoverSteering();
    store.recoverBackgroundWork();
    store.recoverInteractions();
    for (const session of store.unfinished()) {
      const turnId = session.summary.turnId;
      const tools = this.terminalActivityEvents(session, store.activeItems(session.summary.id), "interrupted");
      if (!turnId) {
        if (tools.length) store.record(session.summary, tools, tools.at(-1)!.sequence);
        continue;
      }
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

  private listEntry(stored: SessionListEntry): SessionListEntry {
    const live = this.sessions.get(stored.id);
    return live ? { ...live.summary, workState: this.workState(live), unread: stored.unread } : stored;
  }

  list({ before, limit }: { before?: SessionListCursor; limit?: number }): SessionListEntry[] {
    const result: SessionListEntry[] = [];
    for (const stored of this.store.list(before)) {
      result.push(this.listEntry(stored));
      if (result.length === limit) break;
    }
    return result;
  }

  watchList(listener: (entry: SessionListEntry) => void) {
    this.listListeners.add(listener);
    return () => { this.listListeners.delete(listener); };
  }

  private publishEntry(id: string) {
    if (!this.listListeners.size) return;
    const entry = this.listEntry(this.store.listEntry(id));
    for (const listener of this.listListeners) listener(entry);
  }

  markRead(id: string, through: number) {
    if (this.store.markRead(id, through)) this.publishEntry(id);
  }

  private readonly draftInspections = new Map<string, number>();

  changeLogin(loginId: string, action: "remove" | "signOut" | "start") {
    if (this.draftInspections.has(loginId)) throw new RpcError(rpcError.conflict, "Close Connections before changing this login.");
    if (this.store.loginBusy(loginId)) throw new RpcError(rpcError.conflict, "Finish active or queued work before changing this login.");
    const sessions = [...this.sessions.values()].filter(s => s.summary.loginId === loginId);
    if (sessions.some(s => s.active || s.overlapping?.size || s.inspectors || s.opening)) {
      throw new RpcError(rpcError.conflict, "This login is still in use.");
    }
    return this.registry.changeLogin(loginId, action, async () => {
      this.titles.clear(loginId);
      await Promise.all(sessions.map(session => this.closeRuntime(session)));
    });
  }

  async create({ sessionId, loginId, cwd: directory, ...settings }: ChatSettings & {
    sessionId?: string; loginId: string; cwd: string;
  }): Promise<SessionSummary> {
    this.registry.get(loginId);
    const cwd = await existingDirectory(directory);
    const existing = () => {
      const summary = sessionId && (this.sessions.get(sessionId)?.summary ?? this.store.get(sessionId)?.summary);
      if (!summary) return;
      if (summary.loginId !== loginId || summary.cwd !== cwd) {
        throw new RpcError(rpcError.conflict, "Session ID belongs to another login or directory");
      }
      return summary;
    };
    let previous = existing();
    if (previous) return previous;
    if (Object.keys(settings).length) {
      settings = validateControls(await this.registry.details(loginId, cwd), settings);
      previous = existing();
      if (previous) return previous;
    }
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    this.registry.requireEnabled(loginId);
    const now = new Date().toISOString();
    const session: SessionSummary = {
      options: {}, ...settings, loginId, cwd, id: sessionId ?? randomUUID(), status: "idle", turnId: null, createdAt: now, updatedAt: now,
    };
    this.store.create(session);
    this.publishEntry(session.id);
    return session;
  }

  async configure(id: string, settings: ChatSettings) {
    const prior = this.configuration.get(id);
    const apply = () => this.applySettings(id, settings);
    const pending = prior ? prior.then(apply, apply) : apply();
    this.configuration.set(id, pending);
    try { return await pending; }
    finally { if (this.configuration.get(id) === pending) this.configuration.delete(id); }
  }

  private async applySettings(id: string, settings: ChatSettings) {
    const loginId = this.get(id).summary.loginId;
    const details = await this.registry.details(loginId, this.get(id).summary.cwd);
    const session = this.get(id);
    this.registry.get(loginId);
    settings = validateControls(details, settings, session.summary);
    if (this.stopping) throw new RpcError(rpcError.unavailable, "Daemon is stopping");
    const previous = session.summary;
    const event = this.event(session, { type: "session.settings", settings });
    const summary = { ...session.summary, ...settings, updatedAt: event.at };
    this.store.record(summary, [event], event.sequence);
    session.summary = summary;
    this.publish(session, event);
    const active = session.active;
    const runtime = active?.runtime;
    const model = selectModel(details.models, settings.model);
    if (active && runtime?.configureLive && active.phase === "running" && !active.cancelled && !active.settlement &&
        previous.model === settings.model && active.settings.model === settings.model) {
      const changes = Object.fromEntries((model?.options ?? []).filter(option => option.live &&
        settings.options?.[option.id] !== previous.options?.[option.id] && settings.options?.[option.id] !== undefined)
        .map(option => [option.id, settings.options![option.id]!]));
      if (Object.keys(changes).length) {
        session.liveSettingsTail = (session.liveSettingsTail ?? Promise.resolve()).then(async () => {
          if (session.active !== active || session.runtime !== runtime || active.cancelled || active.settlement) return;
          active.liveRequest = mergeSettings(active.liveRequest ?? active.settings, { options: changes });
          this.syncTelemetry(session);
          await runtime.configureLive!({ model: settings.model, options: changes });
          if (session.active === active && session.runtime === runtime) this.syncTelemetry(session);
        }).catch(error => console.warn("Live provider configuration deferred to next turn:", errorMessage(error)));
        await session.liveSettingsTail;
      }
    }
    return summary;
  }

  watchTelemetry(id: string, listener: (state: SessionTelemetry) => void) {
    const session = this.get(id);
    const telemetry = this.telemetry(session);
    this.syncTelemetry(session);
    const stop = telemetry.watch(listener);
    return { state: telemetry.snapshot, stop };
  }

  private telemetry(session: ManagedSession) {
    return session.telemetry ??= new Telemetry(this.store.context(session.summary.id), context => {
      try { this.store.saveContext(session.summary.id, context); }
      catch (error) { console.error("Unable to save context observation:", errorMessage(error)); }
    }, () => ++this.telemetryRevision);
  }

  private syncTelemetry(session: ManagedSession) {
    const settings = session.active?.liveRequest ?? session.active?.settings;
    this.telemetry(session).metadata(settings && { model: settings.model, options: settings.options });
  }

  async inspect(scope: { sessionId: string } | { loginId: string; cwd: string }): Promise<ConnectionLease> {
    if (!("sessionId" in scope)) return this.inspectDraft(scope.loginId, await existingDirectory(scope.cwd));
    const session = this.get(scope.sessionId);
    if (session.summary.status === "closed" || session.closing) throw new Error("Conversation is closed");
    if (!session.nativeId && !session.runtime && !session.opening && !session.active) {
      const lease = await this.inspectDraft(session.summary.loginId, session.summary.cwd);
      return { ...lease, valid: () => {
        const current = this.get(scope.sessionId);
        return lease.valid() && !current.nativeId && !current.runtime && !current.opening &&
          !current.active && !current.closing && current.summary.status !== "closed";
      } };
    }
    session.inspectors = (session.inspectors ?? 0) + 1;
    const release = async () => { session.inspectors = (session.inspectors ?? 1) - 1; };
    try {
      const runtime = await this.acquireRuntime(session, session.active?.settings.model ?? session.summary.model);
      if (!runtime.connections) throw new Error("This provider cannot inspect connections");
      const source = await runtime.connections();
      return { source, release, valid: () => session.runtime === runtime && !runtime.closed && !session.releasing && !session.closing };
    } catch (error) { await release(); throw error; }
  }

  private async inspectDraft(id: string, cwd: string) {
    const provider = this.registry.get(id);
    if (!provider.inspectDraft) throw new Error("This provider cannot inspect draft connections");
    this.draftInspections.set(id, (this.draftInspections.get(id) ?? 0) + 1);
    const release = () => {
      const count = this.draftInspections.get(id)!;
      if (count === 1) this.draftInspections.delete(id);
      else this.draftInspections.set(id, count - 1);
    };
    try {
      const lease = await provider.inspectDraft(cwd);
      return { ...lease, release: () => lease.release().finally(release) };
    } catch (error) { release(); throw error; }
  }

  async stopBackgroundWork(id: string, workId: string): Promise<void> {
    const session = this.get(id);
    const runtime = session.runtime;
    const item = this.store.item(id, `background:${workId}`);
    if (item?.type !== "background.updated" || item.work.status !== "running" || !item.work.canStop ||
        !runtime?.stopBackgroundWork || runtime.closed || session.releasing || session.closing || session.runtimeRetirementFailed) {
      throw new RpcError(rpcError.unavailable, "Background work is no longer available to stop");
    }
    const stops = session.backgroundStops ??= new Set();
    if (stops.has(workId)) throw new RpcError(rpcError.conflict, "Background work is already stopping");
    stops.add(workId);
    try { await runtime.stopBackgroundWork(workId); }
    finally { stops.delete(workId); }
  }

  private recordBackgroundWork(session: ManagedSession, work: BackgroundWork): void {
    const previous = this.store.item(session.summary.id, `background:${work.id}`);
    const prior = previous?.type === "background.updated" ? previous.work : undefined;
    if (prior?.awaited) work = { ...work, awaited: true };
    const needsReport = prior && isBackgroundActive(prior) && holdsCompletion(prior)
      && (work.status === "completed" || work.status === "failed" || work.status === "exited");
    if ((needsReport || prior?.reportPending) && !isBackgroundActive(work) && work.status !== "unconfirmed" && work.status !== "interrupted") {
      work = { ...work, reportPending: true };
    }
    this.writeBackgroundWork(session, work, previous?.type === "background.updated" ? previous.turnId : null);
  }

  providerForSession(id: string) { return this.registry.get(this.get(id).summary.loginId); }

  backgroundTasks(id: string) { return this.store.backgroundWork(this.get(id).summary.id); }

  awaitBackground(id: string, workId: string, waiting: boolean) {
    const session = this.get(id);
    const item = this.store.item(id, `background:${workId}`);
    if (item?.type !== "background.updated" || (!isBackgroundActive(item.work) && !item.work.reportPending))
      throw new RpcError(rpcError.conflict, "Task is no longer pending");
    if (item.work.kind !== "command" && item.work.kind !== "monitor") throw new RpcError(rpcError.invalidParams, "Only terminals need an explicit wait");
    const { awaited, reportPending, ...work } = item.work;
    this.writeBackgroundWork(session, waiting ? {...work, awaited: true, reportPending} : work, item.turnId);
  }

  private backgroundReported(session: ManagedSession, id: string) {
    const item = this.store.item(session.summary.id, `background:${id}`);
    if (item?.type !== "background.updated" || !item.work.reportPending) return;
    const {reportPending, ...work} = item.work;
    this.writeBackgroundWork(session, work, item.turnId);
  }

  private writeBackgroundWork(session: ManagedSession, work: BackgroundWork, origin: string | null) {
    const turnId = origin ?? work.originTurnId ?? null;
    const event = this.event(session, { type: "background.updated", turnId, work });
    try { this.store.record(session.summary, [event], event.sequence); }
    catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      this.store.stage(event);
    }
    this.publish(session, event);
  }

  private retireBackgroundWork(session: ManagedSession): void {
    for (const current of this.store.backgroundWork(session.summary.id)) {
      const { canStop: _, reportPending: _report, ...work } = current;
      this.recordBackgroundWork(session, { ...work, status: "unconfirmed", endedAt: new Date().toISOString() });
    }
  }

  snapshot(id: string): SessionSnapshot {
    const session = this.get(id);
    const active = session.active;
    const page = this.store.history(id);
    const activeItems = this.store.activeItems(id,true);
    return {
      workState: this.workState(session),
      session: session.summary,
      sequence: session.sequence,
      latestFinishedTurn: this.store.latestFinishedTurn(id),
      ...page,
      timeline: mergeConversationItems(page.timeline, activeItems),
      pendingRequests: activeItems.flatMap(item => item.type === "request.opened" ? [item.request] : []),
      ...(active && { activeTurn: { id: active.id, startedAt: active.startedAt, phase: active.phase } }),
      queued: this.store.queued(id),
      ...(active?.settlementPending ? { settlementPending: true } : {}),
    };
  }

  history(id: string, query: HistoryQuery) {
    this.get(id);
    return this.store.history(id, query);
  }

  readStreamingText(sessionId: string, itemId: string, revision: number, offset: number) {
    this.get(sessionId);
    const page = this.store.streamingText(sessionId, itemId, revision, offset);
    if (!page) throw new RpcError(rpcError.conflict, "Conversation item is no longer streaming or the offset is unavailable");
    return page;
  }

  readItem(sessionId: string, itemId: string, revision: number, offset: number) {
    this.get(sessionId);
    const result = this.store.readPayload(sessionId,itemId,revision,offset);
    if (!result) throw new RpcError(rpcError.conflict, "Conversation content changed or is unavailable");
    return result;
  }

  async commands(scope: { sessionId: string } | { loginId: string; cwd: string }, allowAccounts = true): Promise<ProviderCommand[]> {
    const session = "sessionId" in scope ? this.get(scope.sessionId) : undefined;
    const target = "loginId" in scope ? scope : session!.summary;
    const provider = this.registry.get(target.loginId);
    const cwd = session ? target.cwd : await existingDirectory(target.cwd);
    const runtime = session?.runtime;
    const commands = (runtime && !runtime.closed && !session?.releasing ? await runtime.commands?.() : undefined) ??
      await provider.commands?.(cwd) ?? [];
    return commands.filter(command => !isLocalCommand(provider, command.id) &&
      (allowAccounts || !provider.accountCommands?.includes(command.id)));
  }

  async authorizeAttachment(file: Attachment, sessionId?: string) {
    if (!this.attachments) throw new RpcError(rpcError.unavailable, "Attachments unavailable");
    const attachment = sessionId ? this.store.attachment(sessionId, file) :
      await this.attachments.canPreviewDraft(file) ? file : undefined;
    if (!attachment)
      throw new RpcError(rpcError.notFound, "Attachment is unavailable");
    await this.attachments.resolve([attachment]);
    return conversationAttachment(attachment);
  }

  openAttachment(file: Attachment) {
    if (!this.attachments) throw new RpcError(rpcError.unavailable, "Attachments unavailable");
    return this.attachments.open(file);
  }

  async beginAttachment(name: string, mimeType: string, size: number) {
    const store = this.attachments;
    if (!store) throw new RpcError(rpcError.unavailable, "Attachments unavailable");
    const upload = await store.begin(name,mimeType,size);
    return {
      get active() { return upload.active; },
      abort: upload.abort,
      append: async (bytes:Buffer,offset:number) => {
        const file = await upload.append(bytes,offset);
        return file ? store.draft(file) : null;
      },
    };
  }

  async stageAttachment(path: string) {
    const store = this.attachments;
    if (!store) throw new RpcError(rpcError.unavailable, "Attachments are unavailable");
    return store.draft(await store.stage(path));
  }

  send(id: string, clientMessageId: string, text: string, literal?: true, attachments?: Attachment[], delivery?: Delivery, expectedTurnId?: string) {
    return this.admit(id, clientMessageId, text, literal ? { literal } : undefined, attachments, delivery, expectedTurnId);
  }

  command(id: string, clientMessageId: string, commandId: string, text: string, delivery?: "queue", attachments?: Attachment[], allowAccounts = true) {
    if (!/^[a-z\d][a-z\d_:-]*$/i.test(commandId)) {
      throw new RpcError(rpcError.invalidParams, "Invalid provider command ID");
    }
    const slash = parseSlash(text);
    if (!slash?.name) throw new RpcError(rpcError.invalidParams, "Invalid command invocation");
    const provider = this.registry.get(this.get(id).summary.loginId);
    if (!allowAccounts && provider.accountCommands?.includes(commandId)) {
      throw new RpcError(rpcError.invalidParams, "Manage this account on the host.");
    }
    if (isLocalCommand(provider, commandId)) {
      throw new RpcError(rpcError.invalidParams, "This command is handled by the app.");
    }
    return this.admit(id, clientMessageId, text, { command: { id: commandId, args: slash.args } }, attachments, delivery);
  }

  private async resolveAttachments(attachments?: Attachment[]): Promise<ResolvedAttachment[]> {
    if (!attachments?.length) return [];
    if (!this.attachments) {
      throw new RpcError(rpcError.invalidParams, "This provider does not support the selected attachments");
    }
    return this.attachments.resolve(attachments);
  }

  private turnCatalog(session: ManagedSession, files: ResolvedAttachment[], steering = false) {
    const { loginId, cwd, model, options } = session.summary;
    if (steering && (!files.length || session.active?.attachmentInputs)) return;
    if (files.length || model || Object.keys(options ?? {}).length) return this.registry.details(loginId, cwd);
  }

  private async admit(id: string, clientMessageId: string, text: string, mode?: SendMode, attachments?: Attachment[], delivery?: Delivery | "auto", expectedTurnId?: string, answer?: { requestId: string; resolution: InteractionResolution }): Promise<{ turnId: string }> {
    // The login is immutable; do not retain an evictable ManagedSession across I/O.
    const loginId = this.get(id).summary.loginId;
    const digest = createHash("sha256").update(text);
    if (attachments?.length) digest.update(JSON.stringify(attachments.map(conversationAttachment)));
    const hash = digest.digest("hex");
    const inputHash = mode ? `${"command" in mode ? `command:${JSON.stringify(mode.command)}` : "literal"}:${hash}` : hash;
    // An automatic answer keeps the same receipt across retries even if the active turn changes.
    // Explicit steering binds its receipt to the requested turn.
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
    using queue = delivery === "queue" ? this.queuePreflight(id) : undefined;
    const configuration = this.configuration.get(id);
    if (configuration) await configuration;
    // New inputs must be staged user attachments or belong to this conversation.
    // Queued inputs retain their draft capability for return-to-composer.
    if (attachments?.length) for (const file of attachments) {
      if (!this.attachments || !await this.attachments.canPreviewDraft(file)) {
        const known = this.store.attachment(id,file);
        if (!known)
          throw new RpcError(rpcError.notFound,"Attachment is unavailable");
      }
    }
    const resolved = attachments?.length ? await this.resolveAttachments(attachments) : [];
    const discovery = this.turnCatalog(this.get(id), resolved, delivery === "steer");
    const catalog = discovery && await discovery;
    // Admission from here to the first native send is synchronous. Reacquire the authoritative session.
    const session = this.get(id);
    const repeated = receipt();
    if (repeated) return repeated;
    this.registry.get(loginId);
    if (answer && !this.store.pendingRequests(id).some(request => request.id === answer.requestId && request.responseMode === "message")) {
      throw new RpcError(rpcError.conflict, "Question is no longer pending");
    }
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
    const closedRequest = answer && this.event(session, { type: "request.closed", ...answer });
    const active = session.active;
    const runtime = active?.runtime;
    const steer = runtime?.steer?.bind(runtime);
    const steerable = active && runtime && steer && !active.cancelled && !active.settlement && active.phase === "running" && session.summary.status === "running" && !(mode && "command" in mode);
    if (delivery === "auto") {
      // Resolve automatic delivery only after preflight and prior-turn settlement.
      // No provider-specific policy or second admission attempt is needed.
      delivery = steerable && active.phase === "running" && session.summary.status === "running" &&
        this.registry.get(loginId).capabilities?.steer ? "steer" : "queue";
      expectedTurnId = active?.id;
    }
    if (delivery === "steer") {
      if (!active || active.id !== expectedTurnId) throw new RpcError(rpcError.conflict, "The intended turn is no longer active; send a new message");
      if (!steerable) {
        throw new RpcError(rpcError.conflict, "This turn cannot be steered right now; queue a follow-up instead");
      }
      return this.admitSteering(session, active, { clientMessageId, text, attachments, turnId: active.id, ...(mode && "literal" in mode ? mode : {}) }, resolved, catalog, promptHash, closedRequest);
    }
    const item: QueuedMessage = { clientMessageId, turnId: randomUUID(), text, ...(mode ?? {}), ...(attachments?.length ? { attachments } : {}) };
    const queued = this.store.queued(id);
    if (active || session.pending?.size || queued.length || queue?.held) {
      if (delivery !== "queue") throw new RpcError(rpcError.conflict, "Session must be idle to accept a prompt");
      validateAttachments(inputsFor(catalog, session.summary), resolved);
      const event = this.event(session, { type: "queue.changed", queued: [...queued, item] }, closedRequest ? closedRequest.sequence + 1 : undefined);
      this.store.record(session.summary, closedRequest ? [closedRequest] : [], event.sequence, { enqueue: item, receipt: { clientMessageId, turnId: item.turnId, promptHash } });
      // Only the first follow-up can arm a new queue. An unrelated provider
      // wake or another append must never restart an already held queue.
      if (queue?.held) this.holdQueue(session);
      else if (!queued.length) session.drainWhenIdle = !active?.cancelled;
      this.publish(session, ...(closedRequest ? [closedRequest] : []), event);
      return { turnId: item.turnId };
    }
    this.startTurn(session, item, resolved, catalog, promptHash, closedRequest);
    return { turnId: item.turnId };
  }

  private admitSteering(session: ManagedSession, active: ActiveTurn, item: QueuedMessage, resolved: ResolvedAttachment[], catalog: ProviderDetails | undefined, promptHash?: string, closedRequest?: SessionEvent) {
    active.attachmentInputs ??= inputsFor(catalog, active.settings);
    validateAttachments(active.attachmentInputs, resolved);
    const { clientMessageId, text, attachments, literal } = item;
    const runtime = active.runtime!;
    const steer = runtime.steer!.bind(runtime);
    const steering: SteeringDelivery = { status: "pending" };
    const message = this.event(session, { type: "message.user", turnId: active.id, clientMessageId, text, attachments:attachments?.map(conversationAttachment), steering }, closedRequest ? closedRequest.sequence + 1 : undefined);
    const queue = promptHash === undefined ? this.event(session, { type: "queue.changed", queued: this.store.queued(session.summary.id).filter(entry => entry.clientMessageId !== clientMessageId) }, message.sequence + 1) : undefined;
    this.store.record(session.summary, [...(closedRequest ? [closedRequest] : []), message], queue?.sequence ?? message.sequence, promptHash === undefined ?
      { dequeue: clientMessageId, promoteTurnId: active.id } : { receipt: { clientMessageId, turnId: active.id, promptHash } });
    active.steering.set(clientMessageId, { steering });
    this.publish(session, ...(closedRequest ? [closedRequest] : []), message, ...(queue ? [queue] : []));
    const report = (delivery: SteeringDelivery) => this.reportSteering(session, active, clientMessageId, delivery);
    // Serialize native handoff, not model execution.
    active.steerTail = active.steerTail.then(async () => {
      if (session.active !== active || active.settlement) return;
      if (active.cancelled || active.runtime !== runtime || session.runtime !== runtime) {
        report({ status: "rejected", detail: "The intended turn stopped before the message was submitted." });
        return;
      }
      const pending = active.steering.get(clientMessageId);
      if (!pending) return;
      pending.dispatched = true;
      try { await steer(text, { turnId: active.id, clientMessageId, attachments: resolved, attachmentInputs: active.attachmentInputs, report, ...(literal && { literal }) }); }
      catch (error) { report({ status: error instanceof SteeringRejected ? "rejected" : "uncertain", detail: errorMessage(error) }); }
    }).catch(error => console.error("Unable to record steering outcome:", errorMessage(error)));
    return { turnId: active.id };
  }

  private newTurn(session: ManagedSession, id: string): ActiveTurn {
    return { id, startedAt: new Date().toISOString(), phase: "starting", settings: session.summary,
      cancelled: false, controller: new AbortController(), steering: new Map(),
      steerTail: Promise.resolve(), forcedResult: Promise.withResolvers() };
  }

  private startTurn(session: ManagedSession, item: QueuedMessage, attachments: ResolvedAttachment[], catalog: ProviderDetails | undefined, promptHash?: string, closedRequest?: SessionEvent) {
    if (catalog) validateControls(catalog, session.summary);
    const { clientMessageId, turnId, text } = item;
    const turn = this.newTurn(session, turnId);
    turn.attachmentInputs = inputsFor(catalog, turn.settings);
    validateAttachments(turn.attachmentInputs, attachments);
    const { startedAt } = turn;
    const status = this.event(session, { type: "session.status", status: "running", turnId, startedAt }, closedRequest ? closedRequest.sequence + 1 : undefined);
    const user = this.event(session, { type: "message.user", turnId, clientMessageId, text, attachments: item.attachments?.map(conversationAttachment) }, status.sequence + 1);
    const queue = promptHash === undefined ? this.event(session, { type: "queue.changed", queued: this.store.queued(session.summary.id).filter(entry => entry.clientMessageId !== clientMessageId) }, user.sequence + 1) : undefined;
    const summary = { ...session.summary, status: "running" as const, turnId, updatedAt: user.at };
    this.store.record(summary, [...(closedRequest ? [closedRequest] : []), status, user], queue?.sequence ?? user.sequence, promptHash === undefined ?
      { dequeue: clientMessageId } : { receipt: { clientMessageId, turnId, promptHash } });
    session.summary = summary;
    session.idleSince = undefined;
    session.active = turn;
    session.drainWhenIdle = !!queue?.queued.length;
    this.publish(session, ...(closedRequest ? [closedRequest] : []), status, user, ...(queue ? [queue] : []));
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
    if (queued[0]?.clientMessageId === clientMessageId) this.drainQueue(session);
  }

  withdrawQueued(id: string, clientMessageId: string, withdrawalId: string) {
    const session = this.get(id);
    if (this.store.withdrawal(id, clientMessageId) === withdrawalId) return;
    const queued = this.store.queued(id);
    if (!queued.some(item => item.clientMessageId === clientMessageId)) throw new RpcError(rpcError.conflict, "This message is no longer queued");
    const event = this.event(session, { type: "queue.changed", queued: queued.filter(item => item.clientMessageId !== clientMessageId) });
    this.store.record(session.summary, [], event.sequence, { dequeue: clientMessageId, withdrawalId });
    this.publish(session, event);
    if (queued[0]?.clientMessageId === clientMessageId) this.drainQueue(session);
  }

  async steerQueued(id: string, clientMessageId: string, expectedTurnId: string) {
    this.get(id);
    const queued = this.store.queued(id).find(item => item.clientMessageId === clientMessageId);
    if (!queued || queued.command) throw new RpcError(rpcError.conflict, "This message is not available for steering");
    const resolved = await this.resolveAttachments(queued.attachments);
    const catalog = await this.turnCatalog(this.get(id), resolved, true);
    const session = this.get(id);
    const active = session.active;
    if (!this.store.queued(id).some(item => item.clientMessageId === clientMessageId) || !active || active.id !== expectedTurnId ||
        !active.runtime?.steer || !this.registry.get(session.summary.loginId).capabilities?.steer || active.phase !== "running" ||
        session.summary.status !== "running" || active.cancelled || active.settlement || this.stopping) {
      throw new RpcError(rpcError.conflict, "The queued message cannot be steered right now");
    }
    return this.admitSteering(session, active, queued, resolved, catalog);
  }

  // All requests already in preflight when Stop arrives lose permission to
  // dispatch. A new start gets a fresh group, even across idle session eviction.
  private queuePreflight(id: string) {
    const groups = this.queuePreflights;
    const group = groups.get(id) ?? { pending: 0 };
    groups.set(id, group);
    group.pending++;
    return {
      get held() { return groups.get(id) !== group; },
      [Symbol.dispose]() {
        if (--group.pending === 0 && groups.get(id) === group) groups.delete(id);
      },
    };
  }

  private holdQueue(session: ManagedSession) {
    this.queuePreflights.delete(session.summary.id);
    session.drainWhenIdle = false;
  }

  async startQueued(id: string) {
    if (!this.canStartQueue(this.get(id))) return;
    const item = this.store.queued(id)[0];
    if (!item) return;
    using queue = this.queuePreflight(id);
    const configuration = this.configuration.get(id);
    if (configuration) await configuration;
    const attachments = await this.resolveAttachments(item.attachments);
    const catalog = await this.turnCatalog(this.get(id), attachments);
    const session = this.get(id);
    if (queue.held) return;
    if (!this.canStartQueue(session) || this.store.queueHeadId(id) !== item.clientMessageId) return;
    this.registry.get(session.summary.loginId);
    this.startTurn(session, item, attachments, catalog);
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
    this.holdQueue(session);
    const runtime = turn.runtime;
    if (runtime) {
      // A control acknowledgement can precede a missing terminal event. Keep
      // ownership until the turn settles or the exact runtime is retired.
      const retire = () => { void this.retireInterruptedRuntime(session, turn, runtime); };
      turn.interruptTimer = setTimeout(retire, this.timing.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS);
      void runtime.interrupt(turn.id).catch(retire);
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
    if ("answers" in response && response.attachments?.length && request.responseMode !== "message") {
      throw new RpcError(rpcError.invalidParams, "This native question does not support attachments");
    }
    if (pending) { pending.resolve(response); return; }
    if (request.kind !== "question") throw new RpcError(rpcError.invalidParams,"Unsupported message interaction");
    if ("answers" in response) {
      const text = "Answers to your questions:\n\n" + request.questions.map(question => question.prompt + "\n" +
        response.answers[question.id]!.map(answer => question.options?.find(option => option.id === answer)?.label ?? answer).join(", ")).join("\n\n");
      await this.admit(id, `answer:${createHash("sha256").update(request.id).digest("hex")}`, text, { literal: true }, response.attachments, "auto", undefined, {requestId, resolution:interactionResolution(request,response)});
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
    this.titles.clear();
    clearInterval(this.idleTimer);
    const closed = await Promise.allSettled([...this.sessions.values()].map(
      (session) => session.closing ?? this.closeRuntime(session),
    ));
    await this.retryStorage(() => this.store.flushStaged());
    for (const result of closed) if (result.status === "rejected") throw result.reason;
  }

  private sweepIdle(timeoutMs: number): void {
    const cutoff = performance.now() - timeoutMs;
    for (const session of this.sessions.values()) {
      const { runtime, idleSince } = session;
      if (!runtime && !session.active && !session.opening && !session.closing && !session.releasing && !session.runtimeRetirementFailed && !session.inspectors && !session.telemetry?.watched) {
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
      !session.releasing && !session.runtimeRetirementFailed && !session.pending?.size && !session.inspectors && !session.backgroundStops?.size;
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
    session.telemetry?.detach();
    session.runtimeLifetime?.abort();
    return session.releasing ??= closeWithDeadline(runtime).then(
      () => {
        session.runtime = undefined;
        this.retireBackgroundWork(session);
        session.runtimeRetirementFailed = false;
      },
      (error: unknown) => {
        this.retireBackgroundWork(session);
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
    this.holdQueue(session);
    session.deferredTurnId = undefined;
    const overlapping = [...(session.overlapping ?? [])];
    for (const turn of overlapping) {
      turn.cancelled = true;
      turn.controller.abort();
      turn.forcedResult.resolve({outcome: "interrupted"});
    }
    await Promise.all(overlapping.map(turn => this.awaitSettlement(session, turn)));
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
    const terminal = turn.settlement;
    if (terminal) await this.retryStorage(() => {
      if (session.active === turn) this.commitSettlement(session, turn, terminal);
    });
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

  private async acquireRuntime(session: ManagedSession, model?: string): Promise<ProviderSession> {
    if (session.releasing) await session.releasing;
    if (session.liveSettingsTail) await session.liveSettingsTail;
    if (session.runtime?.closed) await this.releaseRuntime(session, session.runtime);
    if (this.stopping || session.closing) throw new Error("Conversation is closing");
    if (session.runtime) return session.runtime;
    if (session.opening) return session.opening;
    const provider = this.registry.get(session.summary.loginId);
    const lifetime = session.runtimeLifetime = new AbortController();
    const opening = provider.open({
      cwd: session.summary.cwd,
      instructions: [this.instructions, provider.instructions].filter(Boolean).join("\n\n") || undefined,
      shellEnv: { ...this.shellEnv, UNIMUX_SESSION_ID: session.summary.id },
      onUsage: this.registry.usage(session.summary.loginId).observer(),
      onContext: context => {
        if (session.runtimeLifetime === lifetime && !lifetime.signal.aborted) this.telemetry(session).context({
          ...context, nativeSessionId: context.nativeSessionId ?? session.nativeId,
        });
      },
      onTelemetryChanged: field => {
        if (session.runtimeLifetime !== lifetime || lifetime.signal.aborted) return;
        this.syncTelemetry(session);
        if (field !== "metadata") this.telemetry(session).invalidate();
      },
      openTurn: run => session.runtimeLifetime === lifetime && !lifetime.signal.aborted && this.openProviderTurn(session, run),
      backgroundReported: id => {
        if (session.runtimeLifetime === lifetime && !lifetime.signal.aborted) this.backgroundReported(session, id);
      },
      onBackgroundWork: work => {
        if (session.runtimeLifetime === lifetime && !lifetime.signal.aborted) this.recordBackgroundWork(session, work);
      },
      model,
      nativeSessionId: session.nativeId,
      request: (interaction, signal) => this.request(session, undefined, interaction, signal, lifetime.signal),
    });
    session.opening = opening.then(runtime => {
      session.runtime = runtime;
      if (session.active?.phase === "running") session.active.runtime ??= runtime;
      if (!session.active) session.idleSince = performance.now();
      this.telemetry(session).attach(runtime);
      this.syncTelemetry(session);
      return runtime;
    }, error => {
      lifetime.abort();
      this.retireBackgroundWork(session);
      throw error;
    }).finally(() => { session.opening = undefined; });
    return session.opening;
  }

  private turnContext(session: ManagedSession, turn: ActiveTurn): Parameters<ProviderSession["run"]>[1] {
    return {
      settings: turn.settings,
      attachmentInputs: turn.attachmentInputs,
      turnId: turn.id,
      signal: turn.controller.signal,
      saveSessionId: (nativeId) => {
        if (turn.controller.signal.aborted || session.nativeId === nativeId) return;
        if (session.nativeId && session.nativeId !== nativeId) this.telemetry(session).resetContext();
        this.store.setNativeId(session.summary.id, nativeId);
        session.nativeId = nativeId;
      },
      update: (update) => this.update(session, turn, update),
      request: (interaction, signal) => this.request(session, session.overlapping?.has(turn) ? undefined : turn, interaction, signal, turn.controller.signal),
    };
  }

  private openProviderTurn(session: ManagedSession, run: (context: Parameters<ProviderSession["run"]>[1]) => Promise<TurnResult>) {
    if (this.stopping || session.closing || session.releasing || session.summary.status === "closed") return false;
    const turn = this.newTurn(session, randomUUID());
    turn.runtime = session.runtime;
    // A native wake can win the race with an admitted but unacknowledged user prompt.
    // Its output has its own turn ID while the user's receipt retains foreground ownership.
    if (session.active) {
      (session.overlapping ??= new Set()).add(turn);
    } else {
      session.active = turn;
      session.idleSince = undefined;
      this.status(session, "running", turn.id);
      this.turnPhase(session, turn, "running");
    }
    const result = run(this.turnContext(session, turn)).catch((error: unknown): TurnResult => ({ outcome: "failed", error: errorMessage(error) }));
    turn.done = Promise.race([result, turn.forcedResult.promise])
      .then(async terminal => this.finish(session, turn, turn.retirement ? await turn.retirement : terminal))
      .catch((error: unknown) => console.error("Unable to settle provider turn:", errorMessage(error)));
    return true;
  }

  private async run(session: ManagedSession, turn: ActiveTurn, text: string, mode?: SendMode, attachments?: ResolvedAttachment[]): Promise<void> {
    let result: TurnResult;
    try {
      if (!turn.cancelled) await this.acquireRuntime(session, turn.settings.model);
      if (turn.cancelled) {
        result = { outcome: "interrupted" };
      } else {
        const runtime = session.runtime;
        if (!runtime) throw new Error("Provider runtime is unavailable");
        turn.runtime = runtime;
        this.turnPhase(session, turn, "running");
        this.syncTelemetry(session);
        const context = { ...this.turnContext(session, turn), attachments, ...(mode && "literal" in mode ? mode : {}) };
        const command = mode && "command" in mode ? mode.command : undefined;
        const run = command
          ? runtime.runCommand?.(command.id, command.args, context) ??
            Promise.resolve<TurnResult>({ outcome: "failed", error: "This provider does not support that command." })
          : runtime.run(text, context);
        result = await Promise.race([run, turn.forcedResult.promise]);
        this.telemetry(session).refresh(true);
        if (result.errorCode === "authentication_required" && !turn.cancelled) {
          this.registry.expireAuth(session.summary.loginId);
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
    turn.runtime = undefined;
    // Local persistence of already-emitted output is independent of whether
    // the provider succeeded or was stopped. Drain before terminal settlement.
    while (turn.mediaTail) {
      const pending = turn.mediaTail;
      await pending;
      if (turn.mediaTail === pending) break;
    }
    const terminal = turn.cancelled && !turn.retirement ? { outcome: "interrupted" as const } : result;
    turn.settlement = terminal;
    turn.controller.abort();
    await this.retryStorage(() => {
      if (session.active !== turn && !session.overlapping?.has(turn)) return;
      try {
        this.commitSettlement(session, turn, terminal);
      } catch (error) {
        if (!turn.settlementPending) {
          turn.settlementPending = true;
          this.publish(session, this.event(session, { type: "turn.settlementPending", turnId: turn.id }));
        }
        throw error;
      }
    });
  }

  private async retryStorage(write: () => void): Promise<void> {
    const deadline = performance.now() + (this.timing.settlementRetryMs ?? SETTLEMENT_RETRY_MS);
    let retryMs = 25;
    for (;;) {
      try { return write(); }
      catch (error) {
        if (!isDatabaseBusy(error) || performance.now() >= deadline) throw error;
        await delay(retryMs);
        retryMs = Math.min(retryMs * 2, 400);
      }
    }
  }

  private commitSettlement(session: ManagedSession, turn: ActiveTurn, terminal: TurnResult): void {
    let sequence = session.sequence;
    const active = this.store.activeItems(session.summary.id).filter(item => "turnId" in item && item.turnId === turn.id);
    const messages = active.flatMap(item => item.type === "message.assistant" && item.streaming
      ? [this.assistantEvent(session, {turnId:turn.id,itemId:item.itemId,text:item.text,startSequence:item.startSequence,startedAt:item.startedAt,phase:item.phase,delivery:item.delivery,interrupted:true}, ++sequence)] : []);
    const tools = this.terminalActivityEvents(session, active,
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
    const overlapping = session.overlapping?.has(turn);
    const after = this.workState(session, terminal);
    const status = this.event(session, {
      type: "session.status", status: "idle", turnId: turn.id, startedAt: turn.startedAt, ...terminal, ...(overlapping && {overlapping: true}),
      ...(terminal.outcome !== "interrupted" && (after === "working" || after === "waiting" && terminal.outcome === "completed") &&
        { completionDeferred: true }),
    }, sequence + 1);
    const summary = overlapping ? session.summary : { ...session.summary, status: "idle" as const, turnId: null, updatedAt: status.at };
    // Commit final text, tool states and the terminal result before releasing turn ownership.
    this.store.record(summary, [...messages, ...tools, ...deliveryEvents, status], status.sequence, { failIfBusy: true });
    if (overlapping) {
      session.overlapping!.delete(turn);
      this.publish(session, ...messages, ...tools, ...deliveryEvents, status);
      return;
    }
    session.summary = summary;
    session.active = undefined;
    if (terminal.outcome !== "completed") this.holdQueue(session);
    session.deferredTurnId = after === "working" && terminal.outcome !== "interrupted" ? turn.id : undefined;
    this.syncTelemetry(session);
    session.idleSince = performance.now();
    this.publish(session, ...messages, ...tools, ...deliveryEvents, status);
    const continuing = session.overlapping?.values().next().value;
    if (continuing && !this.stopping && !session.closing) {
      session.overlapping!.delete(continuing);
      session.active = continuing;
      session.idleSince = undefined;
      this.status(session, "running", continuing.id);
      this.turnPhase(session, continuing, "running");
    }
    if (session.pending?.size) this.refreshRequestStatus(session);
    this.drainQueue(session);
  }

  private turnPhase(session: ManagedSession, turn: ActiveTurn, phase: ActiveTurnView["phase"]): void {
    if (session.active !== turn || turn.phase === phase) return;
    turn.phase = phase;
    this.publish(session, this.event(session, { type: "turn.phase", turnId: turn.id, startedAt: turn.startedAt, phase }));
  }

  private terminalActivityEvents(
    session: ManagedSession, items: ConversationItem[], status: "failed" | "interrupted" | "unconfirmed",
    sequence = session.sequence,
  ): SessionEvent[] {
    return items.flatMap(item => {
      if (item.type !== "tool.updated" && item.type !== "activity.updated") return [];
      return [this.event(session, { ...conversationActivity(item)!, turnId: item.turnId, status }, ++sequence)];
    });
  }

  private update(session: ManagedSession, turn: ActiveTurn, update: ProviderUpdate | ToolResult): void {
    if ((session.active !== turn && !session.overlapping?.has(turn)) || turn.settlement) return;
    if (update.type === "tool.result") {
      const { tool, files } = update;
      // Establish the row before later provider events arrive. Settlement waits for mediaTail.
      this.update(session, turn, { ...tool, status: "running" });
      turn.mediaTail = (turn.mediaTail ?? Promise.resolve()).then(async () => {
        const attachments: Attachment[] = [];
        const errors: string[] = [];
        for (const [index, file] of files.entries()) {
          try {
            if (!this.attachments) throw new Error("Media storage unavailable");
            attachments.push(await this.attachments.toolFile(file, index + 1));
          } catch (error) {
            errors.push(`Attachment ${index + 1} could not be saved (${errorMessage(error)})`);
          }
        }
        const output = errors.length ? [tool.output, ...errors].filter(Boolean).join("\n") : tool.output;
        this.update(session, turn, { ...tool, output, attachments });
      }).catch(error => console.error("Tool settlement failed:", errorMessage(error)));
      return;
    }
    if (update.type === "media.output") {
      const base = {type:"tool.updated" as const,category:update.category ?? "media",itemId:update.itemId,name:update.name ?? (update.category === "image" ? "Image" : "Media")};
      this.update(session,turn,{...base,status:"running"});
      turn.mediaTail = (turn.mediaTail ?? Promise.resolve()).then(async () => {
        if (!this.attachments) throw new Error("Media storage unavailable");
        const attachment = await this.attachments.media(update.source,update.name);
        this.update(session,turn,{...base,status:"completed",attachments:[attachment]});
      }).catch(() => this.update(session,turn,{...base,status:"failed",detail:"Media could not be saved"})).catch(error=>console.error("Media settlement failed:",errorMessage(error)));
      return;
    }
    if (update.type === "question.asked") {
      const request: PendingRequest = { kind: "question", questions: update.questions, responseMode: "message", turnId: turn.id, id: `async:${turn.id}:${update.itemId}` };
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
      const event = this.event(session, { ...update, turnId: turn.id });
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
    if (!update.delta) return;
    const event = this.event(session, { ...update, turnId: turn.id });
    this.store.stage(event);
    this.publish(session, event);
  }

  private completeMessage(session: ManagedSession, turn: ActiveTurn, update: Extract<ProviderUpdate,{type:"message.completed"}>): void {
    const { itemId, phase, delivery, attachments } = update;
    const id = `assistant:${turn.id}:${itemId}`;
    if (!this.store.item(session.summary.id,id) && update.text) this.appendText(session,turn,{type:"message.delta",itemId,delta:update.text,phase,delivery});
    const item = this.store.item(session.summary.id,id);
    // A late native completion is authoritative even after another answer began.
    const partial = item?.type === "message.assistant" &&
      (item.streaming || (item.superseded && !update.superseded && update.text !== undefined)) ? item : undefined;
    if (item && !partial || !partial && !attachments?.length) return;
    let text = partial?.text ?? "";
    if (update.text !== undefined) text = update.text;
    const citations = update.citations && normalizeWebCitations(update.citations);
    const event = this.assistantEvent(session, {turnId:turn.id,itemId,text,startSequence:partial?.startSequence ?? session.sequence+1,startedAt:partial?.startedAt ?? new Date().toISOString(),
      ...(update.superseded && { interrupted: true, superseded: true }),
      phase:phase ?? partial?.phase,delivery:delivery ?? partial?.delivery,...(citations?.length && {citations}),...(attachments?.length && {attachments})});
    this.store.record(session.summary,[event],event.sequence);
    this.publish(session, event);
  }

  sessionDirectory(id: string) { return this.get(id).summary.cwd; }

  private assistantEvent(session: ManagedSession, message: AssistantMessage, sequence?: number) {
    return this.event(session, { type: "message.assistant", ...message } as const, sequence);
  }

  private request(
    session: ManagedSession, turn: ActiveTurn | undefined, interaction: Interaction, signal?: AbortSignal, runtimeSignal?: AbortSignal,
  ): Promise<InteractionResponse> {
    const lifecycle = turn?.controller.signal;
    if ((turn && (session.active !== turn || turn.settlement)) || lifecycle?.aborted || signal?.aborted || runtimeSignal?.aborted ||
      session.closing || this.stopping) return Promise.resolve({ cancel: true });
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
    const id = session.summary.id;
    const head = this.store.queueHeadId(id);
    if (!head) return;
    void this.startQueued(id).catch(error => {
      console.error("Unable to start queued message:", errorMessage(error));
      if (!session.drainWhenIdle || session.active || this.store.queueHeadId(id) !== head) return;
      this.holdQueue(session);
      this.releaseCompletion(session);
    });
  }

  // Evaluate settlement before committing it, without giving up ownership on a failed write.
  private workState(session: ManagedSession, settling?: TurnResult): SessionWorkState {
    const { id, status } = session.summary;
    if (status === "closed") return "idle";
    if (session.hasRequests ??= this.store.pendingRequests(id).length > 0) return "waiting";
    if ((!settling && session.active) || session.overlapping?.size) return "working";
    const draining = session.drainWhenIdle && (!settling || settling.outcome === "completed");
    if (draining && this.store.queueHeadId(id)) return "working";
    return this.store.holdsCompletion(id) ? "working" : "idle";
  }

  // A wait can be withdrawn or reported without a continuation. Revise the original
  // outcome at its existing anchor, with the release sequence as its notice identity.
  private releaseCompletion(session: ManagedSession) {
    const turnId = session.deferredTurnId;
    if (!turnId) return;
    void this.retryStorage(() => {
      if (session.deferredTurnId !== turnId || this.workState(session) !== "idle") return;
      const outcome = this.store.item(session.summary.id, `outcome:${turnId}`);
      if (outcome?.type !== "session.status" || !outcome.completionDeferred) return;
      const { completionDeferred, ...item } = outcome;
      const event = this.event(session, { type: "conversation.item", item: { ...item, revision: session.sequence + 1 } });
      this.store.record(session.summary, [event], event.sequence, { failIfBusy: true });
      session.deferredTurnId = undefined;
      this.publish(session, event);
    }).catch(error => console.error("Unable to release completion:", errorMessage(error)));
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
    let listChanged = false;
    for (const event of events) {
      const wire = this.store.wireEvent(event);
      if (event.type === "request.opened") session.hasRequests = true;
      if (event.type === "request.closed") session.hasRequests = undefined;
      if (event.type === "session.status" || event.type === "request.opened" || event.type === "request.closed" ||
          event.type === "queue.changed" || event.type === "background.updated" ||
          (event.type === "conversation.item" && event.item.type === "session.status")) {
        wire.workState = this.workState(session);
        if (session.active || wire.workState === "waiting") session.deferredTurnId = undefined;
      }
      if (wire.workState || event.type === "session.title" || event.type === "session.settings") listChanged = true;
      for (const listener of this.listeners) listener(wire);
    }
    if (listChanged) this.publishEntry(session.summary.id);
    if (session.deferredTurnId && events.some(e => e.type === "background.updated" || e.type === "queue.changed")) {
      this.releaseCompletion(session);
    }
    for (const event of events) {
      if (event.type !== "message.user" || this.stopping) continue;
      const { id } = session.summary;
      this.titles.update(session.summary, event, value => {
        const current = this.get(id);
        if (current.summary.title === value) return;
        const change = this.event(current, { type: "session.title", title: value });
        const summary = { ...current.summary, title: value };
        this.store.record(summary, [change], change.sequence);
        current.summary = summary;
        this.publish(current, change);
      });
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
  return {status:"answered",response:"answers" in response && response.attachments ? {...response,attachments:response.attachments.map(conversationAttachment)} : response};
}
