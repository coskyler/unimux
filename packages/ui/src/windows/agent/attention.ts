import type { AgentClient } from "../../agentClient/client";
import type { WindowAttentionSource } from "../attention";
import type { PendingRequest } from "@unimux/agent-protocol";

/** Project session facts into generic window attention, independently of the
 * rendered chat. Old finished turns are history; unresolved requests are live. */
export function agentAttention(client: AgentClient, id: string): WindowAttentionSource {
  return {
    key: `agent:${id}`,
    subscribe(notify) {
      let cursor: number | undefined;
      let previousPending: readonly PendingRequest[] | undefined;
      const requests = new Map<string, AbortController>();

      const changed = () => {
        const { phase, data } = client.getSession(id);
        if (phase !== "ready" || !data) return;
        const result = data.latestFinishedTurn;
        const arrived = cursor !== undefined && result !== undefined && result.sequence > cursor;
        cursor = data.sequence;
        if (arrived) notify();

        if (data.pending === previousPending) return;
        previousPending = data.pending;
        const pending = new Set(data.pending.map(request => request.id));
        for (const [requestId, lifetime] of requests) {
          if (!pending.has(requestId)) {
            lifetime.abort();
            requests.delete(requestId);
          }
        }
        for (const requestId of pending) {
          if (requests.has(requestId)) continue;
          const lifetime = new AbortController();
          requests.set(requestId, lifetime);
          notify(lifetime.signal);
        }
      };
      const release = client.follow(id, changed);
      changed();
      return () => {
        release();
        for (const lifetime of requests.values()) lifetime.abort();
      };
    },
  };
}
