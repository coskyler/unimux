import type { ProviderStatus, SessionSummary } from "@unimux/agent-protocol";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AgentConnectionError, errorText } from "../../agentClient/client";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import type { WindowProps } from "../registry";
import { useProviderAuth } from "./useProviderAuth";

export type AgentSetup = { mode: "setup"; provider?: string; cwd?: string };
export type AgentState = AgentSetup | { mode: "session"; sessionId: string };
type SendMode = { command: { id: string; args: string } } | { literal: true };
type Prompt = { clientMessageId: string; text: string; mode?: SendMode };

function newPrompt(text: string, mode?: SendMode): Prompt {
  return { clientMessageId: crypto.getRandomValues(new Uint32Array(4)).join("-"), text, mode };
}

export function providerName(id: string) {
  return id === "claude" ? "Claude Code" : id === "codex" ? "Codex" : id;
}

export function directoryName(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}

export function useAgentChat({ savedState, setSavedState }: Pick<WindowProps<AgentState>, "savedState" | "setSavedState">) {
  const client = useAgentClient();
  const connection = useAgentConnection();
  const id = savedState.mode === "session" ? savedState.sessionId : undefined;
  const session = useSyncExternalStore(
    useCallback((listener: () => void) => id ? client.follow(id, listener) : () => {}, [client, id]),
    useCallback(() => id ? client.getSession(id) : undefined, [client, id]),
  );
  const [draft, setDraft] = useState("");
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [providerError, setProviderError] = useState<string>();
  const [error, setError] = useState<string>();
  const [operation, setOperation] = useState<"sending" | "choosing" | "resuming">();
  const [unconfirmed, setUnconfirmed] = useState<Prompt>();
  const [creationUnconfirmed, setCreationUnconfirmed] = useState(false);
  const [stoppingTurn, setStoppingTurn] = useState<string>();
  const locked = useRef(false);
  const mounted = useRef(false);
  const data = session?.phase === "missing" ? undefined : session?.data;
  const ready = connection.phase === "ready";
  const setup = savedState.mode === "setup" ? savedState : undefined;
  const provider = data?.session.provider ?? setup?.provider ?? providers.find((entry) => entry.available)?.id;
  const selectedProvider = providers.find((entry) => entry.id === provider);
  const available = selectedProvider?.available === true;
  const canSignIn = selectedProvider?.canSignIn === true;
  const cwd = data?.session.cwd ?? setup?.cwd;
  const canSend = ready && !operation && !unconfirmed && !creationUnconfirmed && Boolean(draft.trim()) &&
    (setup ? available : session?.phase === "ready" && data?.session.status === "idle");
  const turnId = data?.session.turnId;
  const busy = data?.session.status === "running" || data?.session.status === "waiting";
  const stopping = !!turnId && stoppingTurn === turnId;
  const lastPrompt = data?.rows.findLast((row) => row.kind === "user");
  const authFailure = lastPrompt && data?.rows.findLast((row) => row.turnId === lastPrompt.turnId &&
    row.kind === "failure" && row.errorCode === "authentication_required")?.turnId;
  const auth = useProviderAuth(client, canSignIn ? provider : undefined, ready, authFailure);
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

  useEffect(() => {
    if (!ready) return;
    let current = true;
    setProviderError(undefined);
    void client.providers().then((items) => {
      if (current) setProviders(items);
    }, (failure: unknown) => {
      if (current) setProviderError(errorText(failure));
    });
    return () => { current = false; };
  }, [client, ready]);

  function updateSetup(patch: Partial<Omit<AgentSetup, "mode">>) {
    setSavedState((current) => current.mode === "setup" ? { ...current, ...patch } : current);
  }

  function attach(sessionId: string) {
    setSavedState(() => ({ mode: "session", sessionId }));
    setCreationUnconfirmed(false);
    setError(undefined);
  }

  async function chooseFolder() {
    if (locked.current || !setup) return;
    locked.current = true;
    setOperation("choosing");
    setError(undefined);
    try {
      const selected = await client.chooseDirectory(cwd);
      if (selected && mounted.current) updateSetup({ cwd: selected });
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
    let release: (() => void) | undefined;
    let stage: "folder" | "creating" | "subscribing" | "sending" = "folder";
    try {
      let targetId = id;
      if (setup) {
        if (!provider || !available) return;
        if (canSignIn) {
          const state = await client.request("provider.auth", { provider, action: "status" });
          if (!mounted.current) return;
          if (state.status === "signed_out" || state.status === "signing_in" || state.status === "failed") {
            auth.show("composer", state);
            return;
          }
          if (auth.current?.target === "composer") auth.clear();
        }
        let directory = cwd;
        if (!directory) {
          directory = (await client.chooseDirectory()) ?? undefined;
          if (!directory || !mounted.current) return;
          updateSetup({ cwd: directory });
          setOperation("sending");
        }
        stage = "creating";
        const created = await client.request("session.create", { provider, cwd: directory });
        if (!mounted.current) return;
        targetId = created.id;
        attach(targetId);
        stage = "subscribing";
        release = await client.waitUntilSubscribed(targetId);
      }
      if (!targetId || !mounted.current) return;
      stage = "sending";
      const { clientMessageId, mode, text } = prompt;
      if (mode && "command" in mode) {
        await client.request("session.command", {
          sessionId: targetId, clientMessageId, commandId: mode.command.id, args: mode.command.args,
        });
      } else {
        await client.request("session.send", { sessionId: targetId, clientMessageId, text, ...mode });
      }
      setDraft((current) => current === prompt.text ? "" : current);
      setUnconfirmed(undefined);
    } catch (failure) {
      setUnconfirmed(stage === "sending" && failure instanceof AgentConnectionError ? prompt : undefined);
      if (stage === "creating" && failure instanceof AgentConnectionError) {
        setCreationUnconfirmed(true);
        setError("Session creation is unconfirmed. Check Recent sessions for the new session.");
      } else {
        setError(errorText(failure));
      }
    } finally {
      release?.();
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
    id && session?.phase === "syncing" && !operation ? "Loading conversation…" :
    setup ? providerError ?? (providers.length > 0 && !available ? "Choose an available provider." : undefined) : undefined;

  return {
    id, setup, provider, providers, cwd, data, ready, connection, session,
    draft, setDraft, operation, unconfirmed, creationUnconfirmed, notice, error, setError, canSend, busy, stopping,
    canSignIn, auth, authFailure, canRetryPrompt,
    chooseFolder, stop, resume, attach,
    setProvider: (value: string) => { setError(undefined); auth.clear(); updateSetup({ provider: value }); },
    selectRecent: (recent: SessionSummary) => {
      if (recent.id === id) return true;
      if (operation || unconfirmed) return false;
      if (creationUnconfirmed || (setup && !draft.trim()) || session?.phase === "missing") {
        attach(recent.id);
        return true;
      }
      return false;
    },
    startAgain: () => { setCreationUnconfirmed(false); setError(undefined); },
    resetMissing: () => {
      setSavedState(() => ({ mode: "setup" }));
      setUnconfirmed(undefined);
      setError(undefined);
    },
    sendDraft: (mode?: SendMode) => {
      if (canSend) void send(newPrompt(draft, mode));
    },
    retryPrompt: () => { if (canRetryPrompt && lastPrompt) void send(newPrompt(lastPrompt.text)); },
    retrySend: () => { if (unconfirmed) void send(unconfirmed); },
  };
}
