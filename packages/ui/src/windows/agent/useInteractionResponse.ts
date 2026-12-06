import { rpcError, type InteractionResponse } from "@unimux/daemon-protocol";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AgentRpcError, errorText, type AgentClient } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";

type Submission = { choice?: string };
type Listener = () => void;

/** Shared across panes of the same client; a disclosure or a remount does not
 * own the response lock. The daemon's closed item is the only resolution. */
class Responses {
  private readonly pending = new Map<string, Submission>();
  private readonly listeners = new Set<Listener>();
  constructor(private readonly client: AgentClient) {}
  get = (key: string) => this.pending.get(key);
  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private changed() { for (const listener of this.listeners) listener(); }

  async send(sessionId: string, requestId: string, response: InteractionResponse) {
    const key = JSON.stringify([sessionId, requestId]);
    if (this.pending.has(key)) return;
    const state = this.client.getSession(sessionId);
    if (state.phase !== "ready" || !state.data?.pending.some(request => request.id === requestId)) return;
    const submission: Submission = { choice: "choice" in response ? response.choice : undefined };
    this.pending.set(key, submission);
    this.changed();
    let release: (()=>void) | undefined;
    const clear = () => {
      if (this.pending.get(key) === submission) {
        this.pending.delete(key);
        this.changed();
      }
      release?.();
    };
    // Follow only while an answer is in flight, even if its pane is closed.
    release = this.client.follow(sessionId, () => {
      const view = this.client.getSession(sessionId);
      if (view.phase === "missing" || view.phase === "ready" && !view.data?.pending.some(request=>request.id === requestId)) clear();
    });
    try {
      await this.client.request("session.respond", { sessionId, requestId, response });
    } catch (error) {
      clear();
      throw error;
    }
  }
}
const byClient = new WeakMap<AgentClient, Responses>();
function responses(client: AgentClient) {
  let store = byClient.get(client);
  if (!store) byClient.set(client, store = new Responses(client));
  return store;
}

export function useInteractionResponse(sessionId: string, requestId: string, online: boolean) {
  const client = useAgentClient();
  const store = responses(client);
  const key = JSON.stringify([sessionId, requestId]);
  const get = useCallback(() => store.get(key), [store, key]);
  const responding = useSyncExternalStore(store.subscribe, get);
  const [error, setError] = useState<string>();

  async function respond(response: InteractionResponse) {
    if (!online || responding) return;
    setError(undefined);
    try {
      await store.send(sessionId, requestId, response);
    } catch (failure) {
      if (failure instanceof AgentRpcError && failure.code === rpcError.notFound) client.retrySession(sessionId);
      else setError(errorText(failure));
    }
  }
  return { enabled: online && !responding, responding, respond, error, setError };
}
