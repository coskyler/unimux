import { clientId } from "../../agentClient/ids";
import { attachmentKey, acceptsFileType, attachmentFileTypes, attachmentSchema, isBackgroundActive, modelOptions, mergeSettings, parseSlash, type Attachment, type Delivery, type ChatSettings, type SessionSummary, type QueuedMessage } from "@unimux/daemon-protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SavedQuestionDraft } from "./questionDraft";
import { stageAttachments } from "../../agentClient/upload";
import { type AgentClient, AgentRpcError, errorText } from "../../agentClient/client";
import { readItemFields } from "../../agentClient/content";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import { isObject, type JsonValue, type WindowProps } from "../registry";
import { useProviderCatalogs } from "../../providers/catalog";
import { useAccounts } from "../../providers/Providers";
import { lastAgentConfiguration, rememberAgentConfiguration, rememberModel, rememberedModel, optionsForModel, reusableOptions } from "../../providers/preferences";
import { commandScope, providerCommandKey, type DraftIntent } from "./commandCatalog";

export type AgentSetup = ChatSettings & { mode: "setup"; loginId?: string; cwd?: string; optionsInherited?: boolean };
export function newAgentSetup(client: AgentClient, home?: string,
  config: Omit<AgentSetup, "mode"> | undefined = lastAgentConfiguration(client.hostId)): AgentSetup {
  const enabled = client.enabledLogins;
  const { cwd = home, loginId, model, options } = config ?? {};
  const setup = { mode: "setup" as const, ...(cwd && { cwd }) };
  if (loginId && enabled && !enabled.includes(loginId)) return setup;
  return { ...setup, ...(loginId && { loginId }), ...(model && { model }), ...(options && { options, optionsInherited: true }) };
}

export type AgentState = (AgentSetup | { mode: "session"; sessionId: string }) & { draft?: string; draftIntent?: DraftIntent; attachments?: Attachment[]; pending?: Prompt; withdrawal?: Withdrawal; questionDraft?: SavedQuestionDraft };
type Withdrawal = { clientMessageId: string; withdrawalId: string; text: string; attachments?: Attachment[]; mode?: SendMode };
export function readWithdrawal(value: JsonValue | undefined): Withdrawal | undefined {
  if (!isObject(value) || typeof value.withdrawalId !== "string" || !value.withdrawalId || value.withdrawalId.length > 128) return;
  const prompt = readPending(value);
  if (prompt) return { clientMessageId: prompt.clientMessageId, withdrawalId: value.withdrawalId, text: prompt.text, ...(prompt.mode && { mode: prompt.mode }), ...(prompt.attachments?.length && { attachments: prompt.attachments }) };
}
type SendMode = { command: { id: string } } | { literal: true };
type Prompt = { clientMessageId: string; text: string; mode?: SendMode; attachments?: Attachment[]; delivery?: Delivery; expectedTurnId?: string };

export function readDraftIntent(value: JsonValue | undefined, text: string): DraftIntent | undefined {
  if (!isObject(value) || typeof value.scope !== "string" || typeof value.name !== "string" || value.name !== parseSlash(text)?.name) return;
  if (value.literal === true) return { scope: value.scope, name: value.name, literal: true };
  if (typeof value.key === "string" && value.key.length) return { scope: value.scope, name: value.name, key: value.key };
}

export function readAttachments(value: JsonValue | undefined): Attachment[] | undefined {
  if (value === undefined) return [];
  const parsed = attachmentSchema.array().safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readPending(value: JsonValue | undefined): Prompt | undefined {
  if (!isObject(value) || typeof value.clientMessageId !== "string" || !value.clientMessageId ||
      value.clientMessageId.length > 128 || typeof value.text !== "string") return;
  const { clientMessageId, text, mode } = value;
  const attachments = readAttachments(value.attachments);
  if (!attachments || (!text && !attachments.length)) return;
  const delivery: Delivery | undefined = value.delivery === "queue" || value.delivery === "steer" ? value.delivery : undefined;
  const expectedTurnId = typeof value.expectedTurnId === "string" && value.expectedTurnId.length > 0 && value.expectedTurnId.length <= 128 ? value.expectedTurnId : undefined;
  if ((delivery === "steer") !== !!expectedTurnId) return;
  const base = { clientMessageId, text, ...(attachments.length ? { attachments } : {}), ...(delivery && { delivery }), ...(expectedTurnId && { expectedTurnId }) };
  if (mode === undefined) return base;
  if (!isObject(mode)) return;
  if (mode.literal === true) return { ...base, mode: { literal: true } };
  const command = mode.command;
  if (isObject(command) && typeof command.id === "string" && command.id.length > 0 && parseSlash(text)?.name) {
    return { ...base, mode: { command: { id: command.id } } };
  }
}

function newPrompt(text: string, mode?: SendMode, attachments?: Attachment[], delivery?: Delivery, expectedTurnId?: string): Prompt {
  return { clientMessageId: clientId(), text, ...(mode && { mode }), ...(attachments?.length ? { attachments } : {}), ...(delivery && { delivery }), ...(expectedTurnId && { expectedTurnId }) };
}

// An absent draft borrows the pending text. An explicit draft, even an empty one,
// belongs to the user and survives acknowledgment.
function checkpointPrompt(current: AgentState, pending: Prompt): AgentState {
  const { draft = "", ...rest } = current;
  return { ...rest, pending, ...(draft !== pending.text && { draft }) };
}

export function directoryName(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}

export function useAgentChat({ savedState, setSavedState, runTask }: Pick<WindowProps<AgentState>, "savedState" | "setSavedState" | "runTask">,
  homeDirectory: string | undefined, changeHost: (id: string) => void) {
  const client = useAgentClient();
  const { hostId } = client;
  const connection = useAgentConnection();
  const id = savedState.mode === "session" ? savedState.sessionId : undefined;
  const session = useSyncExternalStore(
    useCallback((listener: () => void) => id ? client.follow(id, listener) : () => {}, [client, id]),
    useCallback(() => id ? client.getSession(id) : undefined, [client, id]),
  );
  const draft = savedState.draft ?? savedState.pending?.text ?? "";
  const attachments = savedState.attachments ?? [];
  const [attaching, setAttaching] = useState(false);
  function setDraft(text: string, intent?: DraftIntent) {
    setSavedState(current => {
      const { draftIntent: previous, ...state } = current;
      const selection = intent ?? previous;
      return { ...state, draft: text, ...(selection && selection.scope === scope && selection.name === parseSlash(text)?.name && { draftIntent: selection }) };
    });
  }
  const accounts = useAccounts();
  const [createdSession, setCreatedSession] = useState<SessionSummary>();
  const [error, setError] = useState<string>();
  const [detachedWork, setDetachedWork] = useState(false);
  const [operation, setOperation] = useState<"sending" | "resuming">();
  const unconfirmed = savedState.pending;
  const withdrawal = savedState.withdrawal;
  const [stoppingTurn, setStoppingTurn] = useState<string>();
  const locked = useRef(false);
  const mounted = useRef(false);
  const data = session?.phase === "missing" ? undefined : session?.data;
  const ready = connection.phase === "ready";
  const setup = savedState.mode === "setup" ? savedState : undefined;
  // Creation supplies the controls before the subscription supplies the transcript.
  const summary = data?.session ?? (session?.phase === "syncing" && createdSession?.id === id ? createdSession : undefined);
  const fixedProvider = summary?.loginId;
  const cwd = setup ? setup.cwd ?? homeDirectory : summary?.cwd;
  const setupProviders = accounts.selected;
  const providers = useProviderCatalogs(accounts.entries, setup ? setupProviders : fixedProvider ? [fixedProvider] : [], cwd, ready);
  useEffect(() => fixedProvider ? accounts.watch(fixedProvider) : undefined, [accounts.watch, fixedProvider]);
  const eligible = providers.filter(p => setup ? setupProviders.includes(p.id) : p.id === fixedProvider);
  const models = eligible.flatMap(p => (p.details?.models ?? []).map(model => ({ ...model, loginId: p.id, group: p.name })));
  const wanted = setup ?? summary;
  // Never redirect a saved draft, explicit selection, or retry to another login.
  const wantedProvider = fixedProvider ?? setup?.loginId;
  const pendingCatalog = eligible.some(p => (!wantedProvider || p.id === wantedProvider) && p.available && !p.details && p.error === undefined);
  const footerLoading = !connection.error && session?.phase !== "missing" && session?.phase !== "error" &&
    (!accounts.listSettled || (session?.phase === "syncing" && !summary) || pendingCatalog);
  // Until the initial list settles, the fastest login may not be the default.
  const candidates = wantedProvider ? models.filter(m => m.loginId === wantedProvider) : pendingCatalog ? [] : models;
  const wantedModel = wanted?.model;
  const preferred = wantedModel ? candidates.find(m => m.id === wantedModel) ?? candidates.find(m => m.resolvedModel === wantedModel) : undefined;
  const fallback = candidates.find(m => m.isDefault) ?? candidates[0];
  const savedModel = setup && !preferred && fallback && rememberedModel(hostId, fallback.loginId);
  const model = !setup && wantedModel ? preferred : preferred ??
    (savedModel ? candidates.find(m => m.loginId === fallback?.loginId && m.id === savedModel) : undefined) ?? fallback;
  const loginId = fixedProvider ?? model?.loginId ?? wantedProvider;
  const selectedProvider = providers.find((entry) => entry.id === loginId);
  const draftOptions = setup?.optionsInherited ? reusableOptions(model, setup.options) : setup?.options;
  const settings: ChatSettings = { model: setup ? model?.id : summary?.model ?? model?.id,
    options: setup && model && setup.loginId !== loginId ? optionsForModel(hostId, model) :
      setup ? modelOptions(model, draftOptions) : wanted?.options ?? modelOptions(model) };
  // Once editing begins, another tab changing its preferences must not reconfigure this draft.
  useEffect(() => {
    if (setup && !setup.loginId && !unconfirmed && !footerLoading && loginId && model && (draft || attachments.length)) {
      setSavedState(current => current.mode === "setup" && !current.loginId && !current.pending
        ? {...current, loginId, ...settings} : current);
    }
  }, [setup, loginId, model?.id, footerLoading, draft, attachments.length, unconfirmed]);
  const available = selectedProvider?.available === true;
  const canSignIn = selectedProvider?.canSignIn === true;
  const scope = commandScope(loginId, cwd);
  const draftIntent = savedState.draftIntent?.scope === scope ? savedState.draftIntent : undefined;
  const authState = selectedProvider?.auth?.status;
  const signedOut = authState === "signed_out" || authState === "signing_in" || authState === "failed";
  const capabilities = selectedProvider?.details?.capabilities;
  const attachmentTypes = attachmentFileTypes(model?.attachments ?? capabilities?.attachments);
  const canChangeHost = !!setup && !operation && !attaching && !unconfirmed && !attachments.length;
  const canAttach = !!attachmentTypes.length && ready && !operation && !attaching && !unconfirmed && !withdrawal;
  const canSend = !!selectedProvider && !selectedProvider.retired && !signedOut && ready && !operation && !attaching && !unconfirmed && !withdrawal && Boolean(draft.trim() || attachments.length) &&
    attachments.every(file => acceptsFileType(attachmentTypes,file.mimeType)) &&
    (setup ? !!cwd && available && !!model : session?.phase === "ready" && data?.session.status !== "closed");
  const turnId = data?.session.turnId;
  const busy = data?.session.status === "running" || data?.session.status === "waiting";
  const stopping = !!turnId && (stoppingTurn === turnId || data?.activeTurn?.phase === "stopping");
  const canSteer = !!capabilities?.steer && !!data?.session.turnId && !stopping && data.session.status === "running" && !data.settlementPending && data.activeTurn?.phase === "running" && !data.pending.some(request => request.responseMode !== "message" && request.turnId === data.session.turnId) && !operation && !withdrawal && !unconfirmed;
  function draftDelivery(providerCommand: boolean): Delivery | undefined {
    if (canSteer && !providerCommand) return "steer";
    return busy || data?.queued.length ? "queue" : undefined;
  }
  const items = data?.items;
  const canFreshChat = ready && !!loginId && !!cwd && !operation && !attaching && !unconfirmed && !withdrawal &&
    (!!setup || session?.phase === "ready");
  const lastPrompt = data?.lastPrompt;
  const retryableFailure = useMemo(() => {
    const failure = lastPrompt && items?.findLast(item => item.type === "session.status" && item.turnId === lastPrompt.turnId &&
      item.outcome === "failed" && (item.errorCode === "authentication_required" || item.errorCode === "rate_limit"));
    return failure?.type === "session.status" ? failure : undefined;
  }, [lastPrompt, items]);
  const authFailure = retryableFailure?.errorCode === "authentication_required" ? retryableFailure.turnId ?? undefined : undefined;
  const rateLimitFailure = retryableFailure?.errorCode === "rate_limit" ? retryableFailure.turnId ?? undefined : undefined;
  const { refreshAuth } = accounts;
  useEffect(() => {
    if (authFailure && canSignIn && loginId && ready) void refreshAuth(loginId).catch(() => {});
  }, [authFailure, canSignIn, loginId, ready, refreshAuth]);
  const isCommandText = (text: string) => /^\s*\/[a-z\d][a-z\d_:-]*(?=\s|$)/i.test(text);
  const canRetryPrompt = !!lastPrompt && !lastPrompt.steering && !!retryableFailure && !busy && liveIdle() && !operation && !unconfirmed && !draft.trim() && !attachments.length && !withdrawal && !data?.queued.length &&
    !data?.lastPromptUsedTool &&
    !isCommandText(lastPrompt.text);

  function liveIdle() {
    return ready && session?.phase === "ready" && data?.session.status === "idle";
  }

  useEffect(() => {
    mounted.current = true;
    const release = client.retain();
    return () => { mounted.current = false; release(); };
  }, [client]);

  function updateSetup(patch: Partial<Omit<AgentSetup, "mode">>) {
    setSavedState((current) => current.mode === "setup" ? { ...current, ...patch } : current);
  }

  function attach(sessionId: string) {
    setSavedState(current => ({ mode: "session", sessionId, draft: current.draft ?? "", attachments: current.attachments ?? [] }));
    setError(undefined);
    setDetachedWork(false);
  }

  function freshChat() {
    if (!canFreshChat || locked.current || !loginId || !cwd || attachments.length) return false;
    const retained = !!id && (busy || !!data?.queued.length || !!data?.pending.length ||
      !!items?.some(item => item.type === "background.updated" && isBackgroundActive(item.work)));
    // Like Paseo, retarget the tab; never mutate a conversation shared by other views.
    // The next send creates a new daemon session and therefore a new native context.
    if (!setSavedState(() => ({ mode: "setup", loginId, cwd, ...settings, optionsInherited: true, draft: "" }))) return false;
    setError(undefined);
    setStoppingTurn(undefined);
    setDetachedWork(retained || (!id && detachedWork));
    return true;
  }

  function selectFolder(cwd: string) {
    if (locked.current || !setup || unconfirmed) return;
    setError(undefined);
    updateSetup({ cwd });
  }

  async function send(input: Prompt | (() => Promise<Prompt>)) {
    if (locked.current || !ready) return;
    locked.current = true;
    setOperation("sending");
    setError(undefined);
    setDetachedWork(false);
    try {
      await runTask(async checkpoint => {
        const prompt = typeof input === "function" ? await input() : input;
        if (!mounted.current) return;
        let targetId = id;
        let release: (() => void) | undefined;
        try {
          if (setup) {
            const chosen = unconfirmed ? setup.loginId : loginId;
            if (!chosen) return;
            const directory = cwd;
            if (!directory) throw new Error("Waiting for the working directory on this host.");
            if (!mounted.current) return;
            const initial = unconfirmed ? setup : settings;
            const { model, options } = initial;
            const controls = { model, options };
            if (!unconfirmed && !setSavedState(current => ({
              ...checkpointPrompt(current, prompt), mode: "setup", loginId: chosen, cwd: directory, optionsInherited: false,
              ...Object.fromEntries(Object.entries(controls).filter(([, value]) => value !== undefined)),
            }))) return;
            await checkpoint();
            const created = await client.request("session.create", {
              sessionId: prompt.clientMessageId, loginId: chosen, cwd: directory, ...controls,
            });
            targetId = created.id;
            if (!mounted.current) return;
            setCreatedSession(created);
            if (!setSavedState(current => ({
              mode: "session", sessionId: created.id, ...(current.draft !== undefined && { draft: current.draft }), ...(current.draftIntent && {draftIntent: current.draftIntent}), attachments: current.attachments ?? [], pending: prompt,
            }))) return;
          } else {
            if (!unconfirmed && !setSavedState(current => checkpointPrompt(current, prompt))) return;
            await checkpoint();
          }
          if (!targetId) return;
          if (!mounted.current) return;
          release = await client.waitUntilSubscribed(targetId);
          if (!mounted.current) return;
          const sentSession = client.getSession(targetId).data?.session;
          const { clientMessageId, mode, text, delivery, attachments, expectedTurnId } = prompt;
          if (mode && "command" in mode) {
            await client.request("session.command", { sessionId: targetId, clientMessageId, commandId: mode.command.id, text, ...(delivery === "queue" && { delivery }), ...(attachments?.length && { attachments }) });
          } else {
            await client.request("session.send", { sessionId: targetId, clientMessageId, text, ...mode, ...(delivery && { delivery }), ...(expectedTurnId && { expectedTurnId }), ...(attachments?.length && { attachments }) });
          }
          setSavedState(current => {
            if (current.pending?.clientMessageId !== clientMessageId) return current;
            const { pending: _, draftIntent, ...next } = current;
            const keepDraft = current.draft !== undefined;
            return { ...next, draft: keepDraft ? current.draft ?? "" : "", ...(keepDraft && draftIntent && { draftIntent }), attachments: (current.attachments ?? []).filter(file => !attachments?.some(sent => attachmentKey(sent) === attachmentKey(file))) };
          });
          if (sentSession) rememberAgentConfiguration(hostId, sentSession, model);
        } catch (failure) {
          // A transport error can follow admission. Keep its receipt for explicit retry.
          if (failure instanceof AgentRpcError) {
            setSavedState(current => {
              if (current.pending?.clientMessageId !== prompt.clientMessageId) return current;
              const { pending, ...next } = current;
              return { ...next, draft: current.draft ?? pending.text };
            });
          }
          throw failure;
        } finally { release?.(); }
      });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      locked.current = false;
      setCreatedSession(undefined);
      setOperation(undefined);
    }
  }

  async function addAttachments(select: () => Promise<readonly (File | string)[]>) {
    if (!attachmentTypes.length || locked.current || unconfirmed || withdrawal) return;
    locked.current = true;
    setAttaching(true);
    setError(undefined);
    try {
      await runTask(async () => {
        const inputs = await select();
        await stageAttachments(client, inputs, attachments, attachmentTypes, file => {
          if (mounted.current) setSavedState(current => {
            const existing = current.attachments ?? [];
            return existing.some(item => attachmentKey(item) === attachmentKey(file)) ? current : { ...current, attachments: [...existing, file] };
          });
        });
      });
    } catch (failure) { setError(errorText(failure)); }
    finally { locked.current = false; setAttaching(false); }
  }
  function chooseAttachments() { return addAttachments(async () => await client.chooseAttachments() ?? []); }
  function receiveAttachments(files: File[]) { return addAttachments(async () => files); }

  const canRestore = !!id && ready && !attaching && !operation && !unconfirmed && !withdrawal && !draft.length && !attachments.length;
  async function restoreQueued(item?: QueuedMessage) {
    if (!id || locked.current || !ready || (!withdrawal && (!item || !canRestore))) return;
    const pending: Withdrawal = withdrawal ?? { clientMessageId: item!.clientMessageId, withdrawalId: clientId(), text: item!.text,
      ...(item!.command ? {mode:{command:{id:item!.command.id}}} : item!.literal ? {mode:{literal:true}} : {}),
      ...(item!.attachments?.length && { attachments: item!.attachments }) };
    locked.current = true;
    setOperation("sending");
    setError(undefined);
    try {
      await runTask(async checkpoint => {
        if (!withdrawal && !setSavedState(current => ({ ...current, withdrawal: pending }))) return;
        await checkpoint();
        await client.request("session.queue.withdraw", { sessionId: id, clientMessageId: pending.clientMessageId, withdrawalId: pending.withdrawalId });
        setSavedState(current => {
          if (current.withdrawal?.withdrawalId !== pending.withdrawalId) return current;
          const { withdrawal: _, draftIntent: __, ...next } = current;
          const name = parseSlash(pending.text)?.name;
          const intent: DraftIntent | undefined = scope && name && pending.mode ? { scope, name,
            ...("command" in pending.mode ? {key:providerCommandKey(pending.mode.command.id)} : {literal:true}) } : undefined;
          return { ...next, draft: pending.text, ...(intent && {draftIntent:intent}), attachments: pending.attachments ?? [] };
        });
      });
    } catch (error) {
      if (error instanceof AgentRpcError) setSavedState(current => { const { withdrawal: _, ...next } = current; return next; });
      setError(errorText(error));
    } finally { locked.current = false; setOperation(undefined); }
  }
  async function steerQueued(item: QueuedMessage) {
    if (!id || !turnId || !canSteer || locked.current || item.command) return;
    try { await client.request("session.queue.steer", {sessionId:id,clientMessageId:item.clientMessageId,expectedTurnId:turnId}); }
    catch (error) { setError(errorText(error)); }
  }

  async function queueAction(clientMessageId?: string) {
    if (!id || withdrawal || locked.current) return;
    try {
      if (clientMessageId) await client.request("session.queue.remove", { sessionId: id, clientMessageId });
      else await client.request("session.queue.start", { sessionId: id });
    } catch (failure) { setError(errorText(failure)); }
  }

  async function stop() {
    if (!id || !turnId || stopping) return;
    setStoppingTurn(turnId);
    setError(undefined);
    try {
      const result = await client.request("session.interrupt", { sessionId: id, turnId });
      if (!result.accepted) setStoppingTurn(undefined);
    } catch (failure) {
      setStoppingTurn(undefined);
      setError(errorText(failure));
    }
  }

  async function resume() {
    if (!id || locked.current) return;
    locked.current = true;
    setOperation("resuming");
    setError(undefined);
    try {
      await client.request("session.reopen", { sessionId: id });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      locked.current = false;
      setOperation(undefined);
    }
  }

  const notice = session?.phase === "missing" ? "This saved session could not be found." :
    !ready ? connection.error ?? "Connecting to the daemon…" :
    session?.phase === "error" ? session.error :
    accounts.listError ? accounts.listError :
    accounts.listSettled && loginId && (!selectedProvider || selectedProvider.retired) ? "This login is no longer available." :
    setup && loginId && accounts.listSettled && !accounts.selected.includes(loginId) ? "This login is disabled. Choose another login or enable it in Settings." :
    setup && accounts.selected.length === 0 ? "Select a provider to start a chat." :
    setup && eligible.length && eligible.every(p => p.error) ? "Model catalog unavailable." :
    setup && detachedWork ? "Previous conversation was left active. Use /resume to return." : undefined;

  return {
    hostId, canChangeHost,
    selectHost(next: string) {
      if (canChangeHost && !locked.current && next !== hostId) changeHost(next);
    },
    id, setup, loginId, cwd, homeDirectory, data, ready, connection, session, footerLoading,
    draft, draftIntent, scope, setDraft, attachments, attaching, attachmentTypes, canAttach, chooseAttachments, receiveAttachments, canSteer, queueAction, canRestore, restoreQueued, steerQueued, withdrawal,
    removeAttachment: (key: string) => setSavedState(current => ({ ...current, attachments: (current.attachments ?? []).filter(file => attachmentKey(file) !== key) })),
    operation, unconfirmed, notice, error, setError, canSend, busy, stopping, draftDelivery,
    canSignIn, signedOut, authState, authFailure, rateLimitFailure, canRetryPrompt, models, model, settings, selectedProvider,
    signIn: () => { if (loginId) accounts.signIn(loginId); },
    selectFolder, stop, resume, attach, canFreshChat, freshChat,
    configure: async (patch: ChatSettings, nextProvider = loginId) => {
      if (!nextProvider || unconfirmed) return;
      setError(undefined);
      const target = models.find(m => m.loginId === nextProvider && m.id === (patch.model ?? model?.id));
      const remember = (result: ChatSettings) => {
        if (target && result.options) rememberModel(hostId, target, result.options, patch.model ? undefined : patch.options);
      };
      if (setup) {
        const next = mergeSettings(settings, patch);
        updateSetup({ ...next, loginId: nextProvider, optionsInherited: false });
        remember(next);
      }
      else if (id && ready) {
        try { remember(await client.request("session.configure", { sessionId: id, settings: patch })); }
        catch (failure) { setError(errorText(failure)); }
      }
    },
    selectRecent: (recent: SessionSummary) => {
      if (recent.id === id) return true;
      if (operation || unconfirmed || withdrawal) return false;
      if ((setup && !draft.trim() && !attachments.length) || session?.phase === "missing") {
        attach(recent.id);
        return true;
      }
      return false;
    },
    resetMissing: () => {
      setSavedState(current => ({ ...newAgentSetup(client, homeDirectory), draft: current.draft ?? current.pending?.text ?? "", attachments: current.attachments ?? [] }));
      setError(undefined);
    },
    sendDraft: (mode?: SendMode, delivery?: Delivery) => {
      if (!canSend || (delivery === "steer" && !turnId)) return;
      const chosenDelivery = delivery ?? draftDelivery(!!mode && "command" in mode);
      void send(newPrompt(draft, mode, attachments, chosenDelivery, chosenDelivery === "steer" ? turnId! : undefined));
    },
    retryPrompt: () => {
      if (!canRetryPrompt || !lastPrompt || !id) return;
      void send(async () => {
        const text = lastPrompt.deferred ? (await readItemFields(client, lastPrompt)).text : lastPrompt.text;
        const latest = client.getSession(id).data;
        if (typeof text !== "string" || isCommandText(text) || latest?.lastPrompt?.revision !== lastPrompt.revision ||
            latest.session.status !== "idle" || latest.queued.length || latest.lastPromptUsedTool) {
          throw new Error("This prompt is no longer available to retry.");
        }
        return newPrompt(text, undefined, lastPrompt.attachments);
      });
    },
    retrySend: () => { if (unconfirmed) void send(unconfirmed); },
  };
}
