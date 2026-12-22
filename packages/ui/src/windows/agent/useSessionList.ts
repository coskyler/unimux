import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionListCursor, SessionSummary } from "@unimux/daemon-protocol";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";

const pageSize = 100;

export function useSessionList({ enabled = true, poll = false } = {}) {
  const client = useAgentClient();
  const [sessions, setSessions] = useState<SessionSummary[]>();
  const [error, setError] = useState<string>();
  const load = useRef<() => Promise<void>>(undefined);
  const refresh = useCallback(() => load.current?.() ?? Promise.resolve(), []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let next: ReturnType<typeof setTimeout>;
    let pending: Promise<void> | undefined;

    async function read() {
      const all: SessionSummary[] = [];
      let before: SessionListCursor | undefined;
      try {
        // The cursor follows creation time. A recently active chat can be on any page.
        while (!cancelled) {
          const page = await client.request("sessions.list", { before, limit: pageSize });
          if (cancelled) return;
          all.push(...page);
          if (page.length < pageSize) break;
          const { id, createdAt } = page.at(-1)!;
          before = { id, createdAt };
        }
        setSessions(all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        setError(undefined);
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    }

    load.current = () => {
      clearTimeout(next);
      return pending ??= read().finally(() => {
        pending = undefined;
        if (!cancelled && poll) next = setTimeout(refresh, 15_000);
      });
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(next); load.current = undefined; };
  }, [client, enabled, poll, refresh]);
  return { sessions, error, refresh };
}
