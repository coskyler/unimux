import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useAgentClient, useAgentConnection } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { defineWindow, isObject, type WindowProps } from "../registry";
import { AgentLauncher } from "./AgentLauncher";
import { Conversation } from "./Conversation";
import "./agent.css";

export type AgentSetup = { mode: "setup"; provider?: string; cwd?: string };
type AgentState = AgentSetup | { mode: "session"; sessionId: string };

function AgentWindow({ savedState, setSavedState }: WindowProps<AgentState>) {
  const client = useAgentClient();
  useEffect(() => client.retain(), [client]);
  return (
    <section className="agent-window" aria-label="Agent">
      {savedState.mode === "setup" ? (
        <AgentLauncher
          setup={savedState}
          onChange={(patch) => setSavedState((current) => current.mode === "setup" ? { ...current, ...patch } : current)}
          onAttach={(sessionId) => setSavedState((current) => current.mode === "setup" ? { mode: "session", sessionId } : current)}
        />
      ) : (
        <AttachedSession
          key={savedState.sessionId}
          sessionId={savedState.sessionId}
          onChooseSession={() => setSavedState(() => ({ mode: "setup" }))}
        />
      )}
    </section>
  );
}

function AttachedSession({ sessionId, onChooseSession }: { sessionId: string; onChooseSession(): void }) {
  const client = useAgentClient();
  const connection = useAgentConnection();
  const state = useSyncExternalStore(
    useCallback((listener: () => void) => client.follow(sessionId, listener), [client, sessionId]),
    useCallback(() => client.getSession(sessionId), [client, sessionId]),
  );
  const missing = state.phase === "missing";
  const retryConnection = connection.phase === "offline" || connection.phase === "connecting";
  const notice = missing ? "This saved session could not be found." :
    state.error ?? connection.error ?? "Loading session…";
  return (
    <>
      {state.phase !== "ready" && (
        <div className="agent-notice" role="status">
          <span>{state.data && retryConnection ? "Reconnecting. Showing the last received conversation." : notice}</span>
          {missing && <Button onClick={onChooseSession}>Choose a session</Button>}
          {!missing && connection.phase === "offline" && <Button onClick={client.retry}>Reconnect</Button>}
          {!missing && state.phase === "error" && connection.phase === "ready" && (
            <Button onClick={() => client.retrySession(sessionId)}>Retry</Button>
          )}
        </div>
      )}
      {state.data && !missing && <Conversation data={state.data} online={state.phase === "ready" && connection.phase === "ready"} />}
    </>
  );
}

export const agentWindow = defineWindow<AgentState>({
  kind: "agent",
  version: 1,
  title: "Agent",
  Component: AgentWindow,
  readState(value) {
    if (!isObject(value)) return;
    if (value.mode === "session" && typeof value.sessionId === "string" &&
      value.sessionId.length > 0 && value.sessionId.length <= 128) {
      return { mode: "session", sessionId: value.sessionId };
    }
    if (value.mode === "setup" &&
      (value.provider === undefined || (typeof value.provider === "string" && value.provider.length <= 128)) &&
      (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length <= 32768))) {
      return {
        mode: "setup",
        ...(value.provider !== undefined ? { provider: value.provider } : {}),
        ...(value.cwd !== undefined ? { cwd: value.cwd } : {}),
      };
    }
  },
});
