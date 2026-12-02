import { attachmentSchema, type Attachment, type Delivery, type ChatSettings, type SessionSummary, type SettingChoice } from "@unimux/agent-protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MAX_PROMPT_CHARS, MAX_ATTACHMENT_COUNT, MAX_ATTACHMENT_TOTAL_BYTES } from "@unimux/agent-protocol/constants";
import { AgentRpcError, errorText } from "../../agentClient/client";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import { isObject, type JsonValue, type WindowProps } from "../registry";
import { useAccounts } from "../../providers/Providers";
import { builtInProviders } from "../../providers/icons";
import { rememberModel, useLastModel } from "../../providers/preferences";

export type AgentSetup = ChatSettings & { mode: "setup"; provider?: string; cwd: string };
export type AgentState = (AgentSetup | { mode: "session"; sessionId: string }) & { draft?: string; attachments?: Attachment[]; pending?: Prompt };
type SendMode = { command: { id: string; args: string } } | { literal: true };
type Prompt = { clientMessageId: string; text: string; mode?: SendMode; attachments?: Attachment[]; delivery?: Delivery; expectedTurnId?: string };

export function readAttachments(value: JsonValue | undefined): Attachment[] | undefined {
  if (value === undefined) return [];
  const parsed = attachmentSchema.array().max(MAX_ATTACHMENT_COUNT).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readPending(value: JsonValue | undefined): Prompt | undefined {
  if (!isObject(value) || typeof value.clientMessageId !== "string" || !value.clientMessageId ||
      value.clientMessageId.length > 128 || typeof value.text !== "string" || value.text.length > MAX_PROMPT_CHARS) return;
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
  if (isObject(command) && typeof command.id === "string" && command.id.length > 0 && command.id.length <= 128 &&
      typeof command.args === "string" && command.args.length <= MAX_PROMPT_CHARS) {
    return { ...base, mode: { command: { id: command.id, args: command.args } } };
  }
}

function newPrompt(text: string, mode?: SendMode, attachments?: Attachment[], delivery?: Delivery, expectedTurnId?: string): Prompt {
  return { clientMessageId: crypto.getRandomValues(new Uint32Array(4)).join("-"), text, ...(mode && { mode }), ...(attachments?.length ? { attachments } : {}), ...(delivery && { delivery }), ...(expectedTurnId && { expectedTurnId }) };
}

export function selectedChoice(choices: SettingChoice[] | undefined, preferred?: string) {
  return choices?.find(choice => choice.id === preferred)?.id ?? choices?.[0]?.id;
}

export function providerName(id: string) {
  return builtInProviders.find(p => p.id === id)?.name ?? id;
}

export function directoryName(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}

export function useAgentChat({ savedState, setSavedState, runTask }: Pick<WindowProps<AgentState>, "savedState" | "setSavedState" | "runTask">, homeDirectory: string) {
  const client = useAgentClient();
  const connection = useAgentConnection();
  const id = savedState.mode === "session" ? savedState.sessionId : undefined;
  const session = useSyncExternalStore(
    useCallback((listener: () => void) => id ? client.follow(id, listener) : () => {}, [client, id]),
    useCallback(() => id ? client.getSession(id) : undefined, [client, id]),
  );
  const draft = savedState.draft ?? "";
  const attachments = savedState.attachments ?? [];
  const [attaching, setAttaching] = useState(false);
  function setDraft(text: string) {
    setSavedState(current => ({ ...current, draft: text }));
  }
  const accounts = useAccounts();
  const last = useLastModel();
  const providers = accounts.entries;
  const [error, setError] = useState<string>();
  const [operation, setOperation] = useState<"sending" | "choosing" | "resuming">();
  const unconfirmed = savedState.pending;
  const [stoppingTurn, setStoppingTurn] = useState<string>();
  const locked = useRef(false);
  const mounted = useRef(false);
  const data = session?.phase === "missing" ? undefined : session?.data;
  const ready = connection.phase === "ready";
  const setup = savedState.mode === "setup" ? savedState : undefined;
  const fixedProvider = data?.session.provider;
  useEffect(() => fixedProvider ? accounts.watch(fixedProvider) : undefined, [accounts.watch, fixedProvider]);
  const eligible = providers.filter(p => setup ? accounts.selected.includes(p.id) : p.id === fixedProvider);
  const models = eligible.flatMap(p => (p.details?.models ?? []).map(model => ({ ...model, provider: p.id, group: p.name })));
  const wanted = setup ?? data?.session;
  const wantedProvider = fixedProvider ?? (eligible.some(p => p.id === setup?.provider) ? setup?.provider : undefined);
  const candidates = models.filter(m => !wantedProvider || m.provider === wantedProvider);
  const preferred = candidates.find(m => m.id === wanted?.model) ??
    (setup ? candidates.find(m => m.provider === last?.provider && m.id === last?.model) : undefined);
  const awaitingPreference = setup && !preferred && eligible.some(p => p.available && !p.details && !p.error &&
    (p.id === wantedProvider || (setup.model && !wantedProvider) || p.id === last?.provider));
  const model = awaitingPreference || (!setup && wanted?.model) ? preferred :
    preferred ?? candidates.find(m => m.isDefault) ?? candidates[0];
  const provider = fixedProvider ?? model?.provider ?? wantedProvider;
  const desiredEffort = wanted?.effort ?? (setup ? last?.effort : undefined);
  const effort = data?.session.effort ?? (desiredEffort && model?.efforts.includes(desiredEffort)
    ? desiredEffort : model?.defaultEffort ?? "default");
  const selectedProvider = providers.find((entry) => entry.id === provider);
  const settings: ChatSettings = { model: setup ? model?.id : data?.session.model ?? model?.id, effort,
    speed: data?.session.speed ?? selectedChoice(model?.speeds, wanted?.speed),
    permissions: data?.session.permissions ?? selectedChoice(model?.permissions, wanted?.permissions),
    agentMode: data?.session.agentMode ?? selectedChoice(selectedProvider?.details?.modes, wanted?.agentMode) };
  const available = selectedProvider?.available === true;
  const canSignIn = selectedProvider?.canSignIn === true;
  const cwd = data?.session.cwd ?? setup?.cwd;
  const authState = selectedProvider?.auth?.status;
  const signedOut = authState === "signed_out" || authState === "signing_in" || authState === "failed";
  const capabilities = selectedProvider?.details?.capabilities;
  const mimeTypes = capabilities?.attachmentMimeTypes ?? [];
  const canSteer = !!capabilities?.steer && !!data?.session.turnId && data.session.status === "running" && !data.settlementPending && data.activeTurn?.phase !== "stopping";
  const canSend = !signedOut && ready && !operation && !attaching && !unconfirmed && Boolean(draft.trim() || attachments.length) &&
    attachments.every(file => mimeTypes.includes(file.mimeType)) && attachments.reduce((bytes, file) => bytes + file.size, 0) <= MAX_ATTACHMENT_TOTAL_BYTES &&
    (setup ? available && !!model : session?.phase === "ready" && data?.session.status !== "closed");
  const turnId = data?.session.turnId;
  const busy = data?.session.status === "running" || data?.session.status === "waiting";
  const stopping = !!turnId && (stoppingTurn === turnId || data?.activeTurn?.phase === "stopping");
  const items = data?.items;
  const lastPrompt = useMemo(() => items?.findLast(item => item.type === "message.user"), [items]);
  const authFailure = useMemo(() => {
    const failure = lastPrompt && items?.findLast(item => item.type === "session.status" && item.turnId === lastPrompt.turnId &&
      item.outcome === "failed" && item.errorCode === "authentication_required");
    return failure?.type === "session.status" ? failure.turnId ?? undefined : undefined;
  }, [lastPrompt, items]);
  const { refreshAuth } = accounts;
  useEffect(() => {
    if (authFailure && canSignIn && provider && ready) void refreshAuth(provider).catch(() => {});
  }, [authFailure, canSignIn, provider, ready, refreshAuth]);
  const canRetryPrompt = !!lastPrompt && !!authFailure && !busy && liveIdle() && !operation && !unconfirmed && !draft.trim() && !attachments.length &&
    !items?.some(item => item.type === "tool.updated" && item.turnId === authFailure) &&
    !/^\s*\/[a-z\d][a-z\d_:-]*(?=\s|$)/i.test(lastPrompt.text);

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
  }

  async function chooseFolder() {
    if (locked.current || !setup || unconfirmed) return;
    locked.current = true;
    setOperation("choosing");
    setError(undefined);
    try {
      await runTask(async () => {
        const selected = await client.chooseDirectory(setup.cwd);
        if (selected && mounted.current) updateSetup({ cwd: selected });
      });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      locked.current = false;
      setOperation(undefined);
    }
  }

  async function send(prompt: Prompt) {
    if (locked.current || !ready) return;
    locked.current = true;
    setOperation("sending");
    setError(undefined);
    try {
      await runTask(async checkpoint => {
        let targetId = id;
        let release: (() => void) | undefined;
        try {
          if (setup) {
            const chosen = unconfirmed ? setup.provider : provider;
            if (!chosen) return;
            const directory = setup.cwd;
            if (!mounted.current) return;
            const initial = unconfirmed ? setup : settings;
            const { model, effort, speed, permissions, agentMode } = initial;
            const controls = { model, effort, speed, permissions, agentMode };
            if (!unconfirmed && !setSavedState(current => ({
              ...current, mode: "setup", provider: chosen, cwd: directory,
              ...Object.fromEntries(Object.entries(controls).filter(([, value]) => value !== undefined)),
              pending: prompt,
            }))) return;
            await checkpoint();
            const created = await client.request("session.create", {
              sessionId: prompt.clientMessageId, provider: chosen, cwd: directory, ...controls,
            });
            targetId = created.id;
            if (!mounted.current || !setSavedState(current => ({
              mode: "session", sessionId: created.id, draft: current.draft ?? "", attachments: current.attachments ?? [], pending: prompt,
            }))) return;
          } else {
            if (!unconfirmed && !setSavedState(current => ({ ...current, pending: prompt }))) return;
            await checkpoint();
          }
          if (!targetId) return;
          if (!mounted.current) return;
          release = await client.waitUntilSubscribed(targetId);
          if (!mounted.current) return;
          const { clientMessageId, mode, text, delivery, attachments, expectedTurnId } = prompt;
          if (mode && "command" in mode) {
            await client.request("session.command", { sessionId: targetId, clientMessageId, commandId: mode.command.id, args: mode.command.args, ...(delivery === "queue" && { delivery }), ...(attachments?.length && { attachments }) });
          } else {
            await client.request("session.send", { sessionId: targetId, clientMessageId, text, ...mode, ...(delivery && { delivery }), ...(expectedTurnId && { expectedTurnId }), ...(attachments?.length && { attachments }) });
          }
          setSavedState(current => {
            if (current.pending?.clientMessageId !== clientMessageId) return current;
            const { pending: _, ...next } = current;
            return { ...next, draft: current.draft === text ? "" : current.draft ?? "", attachments: (current.attachments ?? []).filter(file => !attachments?.some(sent => sent.id === file.id)) };
          });
          if (provider && settings.model) rememberModel(provider, settings.model, settings.effort);
        } catch (failure) {
          // A transport error can follow admission. Keep its receipt for explicit retry.
          if (failure instanceof AgentRpcError) {
            setSavedState(current => {
              if (current.pending?.clientMessageId !== prompt.clientMessageId) return current;
              const { pending: _, ...next } = current;
              return next;
            });
          }
          throw failure;
        } finally { release?.(); }
      });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      locked.current = false;
      setOperation(undefined);
    }
  }

  async function chooseAttachments() {
    if (!mimeTypes.length || locked.current || unconfirmed || attachments.length >= MAX_ATTACHMENT_COUNT) return;
    locked.current = true;
    setAttaching(true);
    setError(undefined);
    try {
      await runTask(async () => {
        const paths = await client.chooseAttachments(mimeTypes);
        let total = attachments.reduce((bytes, file) => bytes + file.size, 0);
        const selected = new Set(attachments.map(file => file.id));
        for (const path of (paths ?? []).slice(0, MAX_ATTACHMENT_COUNT - attachments.length)) {
          if (!mounted.current) return;
          const file = await client.request("attachment.stage", { path });
          if (!mimeTypes.includes(file.mimeType)) throw new Error("This provider does not support that file type.");
          if (selected.has(file.id)) continue;
          if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) throw new Error("Total attachment size exceeds 40 MiB.");
          total += file.size;
          selected.add(file.id);
          if (mounted.current) setSavedState(current => {
            const existing = current.attachments ?? [];
            return existing.some(item => item.id === file.id) || existing.length >= MAX_ATTACHMENT_COUNT ? current : { ...current, attachments: [...existing, file] };
          });
        }
      });
    } catch (failure) { setError(errorText(failure)); }
    finally { locked.current = false; setAttaching(false); }
  }

  async function queueAction(clientMessageId?: string) {
    if (!id) return;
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
    !ready ? connection.error ?? "Connecting to the agent daemon…" :
    session?.phase === "error" ? session.error :
    setup && accounts.selected.length === 0 ? "Select a provider to start a chat." :
    setup && eligible.length && eligible.every(p => p.error) ? "Model catalog unavailable." : undefined;

  return {
    id, setup, provider, cwd, homeDirectory, data, ready, connection, session,
    draft, setDraft, attachments, attaching, mimeTypes, chooseAttachments, canSteer, queueAction,
    removeAttachment: (id: string) => setSavedState(current => ({ ...current, attachments: (current.attachments ?? []).filter(file => file.id !== id) })),
    operation, unconfirmed, notice, error, setError, canSend, busy, stopping,
    canSignIn, signedOut, authState, authFailure, canRetryPrompt, models, model, settings, selectedProvider,
    signIn: () => { if (provider) accounts.signIn(provider); },
    chooseFolder, stop, resume, attach,
    configure: async (patch: ChatSettings, nextProvider = provider) => {
      if (!nextProvider || unconfirmed) return;
      setError(undefined);
      if (setup) updateSetup({ ...patch, provider: nextProvider });
      else if (id && ready) {
        try { await client.request("session.configure", { sessionId: id, settings: patch }); }
        catch (failure) { setError(errorText(failure)); }
      }
    },
    selectRecent: (recent: SessionSummary) => {
      if (recent.id === id) return true;
      if (operation || unconfirmed) return false;
      if ((setup && !draft.trim() && !attachments.length) || session?.phase === "missing") {
        attach(recent.id);
        return true;
      }
      return false;
    },
    resetMissing: () => {
      setSavedState(current => ({ mode: "setup", cwd: homeDirectory, draft: current.draft ?? "", attachments: current.attachments ?? [] }));
      setError(undefined);
    },
    sendDraft: (mode?: SendMode, delivery?: Delivery) => {
      if (!canSend || (delivery === "steer" && !turnId)) return;
      const chosenDelivery = delivery ?? (busy || data?.queued.length ? "queue" : undefined);
      void send(newPrompt(draft, mode, attachments, chosenDelivery, chosenDelivery === "steer" ? turnId! : undefined));
    },
    retryPrompt: () => { if (canRetryPrompt && lastPrompt) void send(newPrompt(lastPrompt.text, undefined, lastPrompt.attachments)); },
    retrySend: () => { if (unconfirmed) void send(unconfirmed); },
  };
}
