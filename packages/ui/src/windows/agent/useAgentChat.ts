import type { ChatSettings, SessionSummary, SettingChoice } from "@unimux/agent-protocol";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MAX_PROMPT_CHARS } from "@unimux/agent-protocol/constants";
import { AgentRpcError, errorText } from "../../agentClient/client";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import { isObject, type JsonValue, type WindowProps } from "../registry";
import { useAccounts } from "../../providers/Providers";
import { builtInProviders } from "../../providers/icons";
import { rememberModel, useLastModel } from "../../providers/preferences";

export type AgentSetup = ChatSettings & { mode: "setup"; provider?: string; cwd?: string };
export type AgentState = (AgentSetup | { mode: "session"; sessionId: string }) & { draft?: string; pending?: Prompt };
type SendMode = { command: { id: string; args: string } } | { literal: true };
type Prompt = { clientMessageId: string; text: string; mode?: SendMode };

export function readPending(value: JsonValue | undefined): Prompt | undefined {
  if (!isObject(value) || typeof value.clientMessageId !== "string" || !value.clientMessageId ||
      value.clientMessageId.length > 128 || typeof value.text !== "string" || !value.text || value.text.length > MAX_PROMPT_CHARS) return;
  const { clientMessageId, text, mode } = value;
  if (mode === undefined) return { clientMessageId, text };
  if (!isObject(mode)) return;
  if (mode.literal === true) return { clientMessageId, text, mode: { literal: true } };
  const command = mode.command;
  if (isObject(command) && typeof command.id === "string" && command.id.length > 0 && command.id.length <= 128 &&
      typeof command.args === "string" && command.args.length <= MAX_PROMPT_CHARS) {
    return { clientMessageId, text, mode: { command: { id: command.id, args: command.args } } };
  }
}

function newPrompt(text: string, mode?: SendMode): Prompt {
  return { clientMessageId: crypto.getRandomValues(new Uint32Array(4)).join("-"), text, ...(mode && { mode }) };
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

export function useAgentChat({ savedState, setSavedState, runTask }: Pick<WindowProps<AgentState>, "savedState" | "setSavedState" | "runTask">) {
  const client = useAgentClient();
  const connection = useAgentConnection();
  const id = savedState.mode === "session" ? savedState.sessionId : undefined;
  const session = useSyncExternalStore(
    useCallback((listener: () => void) => id ? client.follow(id, listener) : () => {}, [client, id]),
    useCallback(() => id ? client.getSession(id) : undefined, [client, id]),
  );
  const draft = savedState.draft ?? "";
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
  const canSend = !signedOut && ready && !operation && !unconfirmed && Boolean(draft.trim()) &&
    (setup ? available && !!model : session?.phase === "ready" && data?.session.status === "idle");
  const turnId = data?.session.turnId;
  const busy = data?.session.status === "running" || data?.session.status === "waiting";
  const stopping = !!turnId && stoppingTurn === turnId;
  const rows = data?.rows;
  const lastPrompt = useMemo(() => rows?.findLast(row => row.kind === "user"), [rows]);
  const authFailure = useMemo(() => lastPrompt && rows?.findLast(row => row.turnId === lastPrompt.turnId &&
    row.kind === "failure" && row.errorCode === "authentication_required")?.turnId, [lastPrompt, rows]);
  const { refreshAuth } = accounts;
  useEffect(() => {
    if (authFailure && canSignIn && provider && ready) void refreshAuth(provider).catch(() => {});
  }, [authFailure, canSignIn, provider, ready, refreshAuth]);
  const canRetryPrompt = !!lastPrompt && !!authFailure && !busy && liveIdle() && !operation && !unconfirmed && !draft.trim() &&
    !data?.rows.some((row) => row.turnId === authFailure && row.kind === "tool") &&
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
    setSavedState(current => ({ mode: "session", sessionId, draft: current.draft ?? "" }));
    setError(undefined);
  }

  async function chooseFolder() {
    if (locked.current || !setup || unconfirmed) return;
    locked.current = true;
    setOperation("choosing");
    setError(undefined);
    try {
      await runTask(async () => {
        const selected = await client.chooseDirectory(cwd);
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
    setOperation(setup && !cwd ? "choosing" : "sending");
    setError(undefined);
    try {
      await runTask(async checkpoint => {
        let targetId = id;
        let release: (() => void) | undefined;
        try {
          if (setup) {
            const chosen = unconfirmed ? setup.provider : provider;
            if (!chosen) return;
            const directory = setup.cwd ?? await client.chooseDirectory();
            if (!directory || !mounted.current) return;
            const initial = unconfirmed ? setup : settings;
            const { model, effort, speed, permissions, agentMode } = initial;
            const controls = { model, effort, speed, permissions, agentMode };
            if (!unconfirmed && !setSavedState(current => ({
              ...current, mode: "setup", provider: chosen, cwd: directory,
              ...Object.fromEntries(Object.entries(controls).filter(([, value]) => value !== undefined)),
              pending: prompt,
            }))) return;
            await checkpoint();
            setOperation("sending");
            const created = await client.request("session.create", {
              sessionId: prompt.clientMessageId, provider: chosen, cwd: directory, ...controls,
            });
            targetId = created.id;
            if (!mounted.current || !setSavedState(current => ({
              mode: "session", sessionId: created.id, draft: current.draft ?? "", pending: prompt,
            }))) return;
          } else {
            if (!unconfirmed && !setSavedState(current => ({ ...current, pending: prompt }))) return;
            await checkpoint();
          }
          if (!targetId) return;
          if (!mounted.current) return;
          release = await client.waitUntilSubscribed(targetId);
          if (!mounted.current) return;
          const { clientMessageId, mode, text } = prompt;
          if (mode && "command" in mode) {
            await client.request("session.command", { sessionId: targetId, clientMessageId, commandId: mode.command.id, args: mode.command.args });
          } else {
            await client.request("session.send", { sessionId: targetId, clientMessageId, text, ...mode });
          }
          setSavedState(current => {
            if (current.pending?.clientMessageId !== clientMessageId) return current;
            const { pending: _, ...next } = current;
            return { ...next, draft: current.draft === text ? "" : current.draft ?? "" };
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
    id, setup, provider, cwd, data, ready, connection, session,
    draft, setDraft, operation, unconfirmed, notice, error, setError, canSend, busy, stopping,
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
      if ((setup && !draft.trim()) || session?.phase === "missing") {
        attach(recent.id);
        return true;
      }
      return false;
    },
    resetMissing: () => {
      setSavedState(current => ({ mode: "setup", draft: current.draft ?? "" }));
      setError(undefined);
    },
    sendDraft: (mode?: SendMode) => {
      if (canSend) void send(newPrompt(draft, mode));
    },
    retryPrompt: () => { if (canRetryPrompt && lastPrompt) void send(newPrompt(lastPrompt.text)); },
    retrySend: () => { if (unconfirmed) void send(unconfirmed); },
  };
}
