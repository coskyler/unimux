import { sessionKey } from "../../agentClient/hosts";
import type { AgentClient } from "../../agentClient/client";
import type { WindowAttentionSource } from "../attention";
import type { PendingRequest } from "@unimux/daemon-protocol";

/** Feed session facts into attention only when a notice could have changed. */
export function agentAttention(client: AgentClient, id: string): WindowAttentionSource {
  return {
    key: "agent:" + sessionKey(client.hostId, id),
    subscribe(notify) {
      let previousPending: readonly PendingRequest[] | undefined;
      let lastCompletion: number | undefined;
      const changed = () => {
        const { phase, data } = client.getSession(id);
        if (phase !== "ready" || !data) return;
        const completion = data.latestFinishedTurn?.sequence;
        if (previousPending === data.pending && lastCompletion === completion) return;
        const pending = data.pending.map(request => request.id);
        const changed = lastCompletion !== completion || previousPending?.length !== pending.length ||
          previousPending.some((request, i) => request.id !== pending[i]);
        previousPending = data.pending;
        lastCompletion = completion;
        // Stream events can run ahead of the last checkpoint. Only completions advance the durable cursor.
        if (changed) notify({ sequence: completion ?? 0, latestNotice: completion, active: pending });
      };
      const release = client.follow(id, changed);
      changed();
      return release;
    },
  };
}
