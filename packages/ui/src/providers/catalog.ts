import { useEffect, useState } from "react";
import type { ProviderDetails } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import type { Catalog } from "./Providers";

type Details = { details?: ProviderDetails; retry?: () => void };
type CatalogRead = { cwd: string; auth: string | null; value: Details };

/** A catalog belongs to one login and working directory. */
export function useProviderCatalogs(entries: Catalog[], ids: string[], cwd: string | undefined, ready: boolean) {
  const client = useAgentClient();
  const scope = JSON.stringify(entries.filter(p => p.available && ids.includes(p.id)).map(p => [p.id, p.auth?.status]));
  const [snapshot, setSnapshot] = useState<Record<string, CatalogRead>>({});
  useEffect(() => {
    if (!cwd || !ready) return;
    let cancelled = false;
    const providers: [string, string | null][] = JSON.parse(scope);
    const reading = new Set<string>();
    const fetched = new Map<string, number>();
    // Narrowing the picker to the session provider keeps its catalog visible during refresh.
    setSnapshot(current => {
      const retained: Record<string, CatalogRead> = {};
      for (const [loginId, auth] of providers) {
        const read = current[loginId];
        if (read?.cwd === cwd && read.auth === auth && read.value.details) retained[loginId] = read;
      }
      return retained;
    });
    function load() {
      if (cancelled) return;
      for (const [loginId, auth] of providers) {
        if (reading.has(loginId) || Date.now() - (fetched.get(loginId) ?? 0) < 45_000) continue;
        reading.add(loginId);
        const publish = (value: Details) => {
          if (cancelled) return;
          setSnapshot(current => {
            const read = current[loginId];
            // A failed background refresh must not remove working controls.
            if (!value.details && read && read.cwd === cwd && read.auth === auth && read.value.details) return current;
            return { ...current, [loginId]: { cwd: cwd!, auth, value } };
          });
        };
        publish({});
        void client.request("login.details", { loginId, cwd: cwd! }).then(details => {
          fetched.set(loginId, Date.now()); publish({ details });
        }, () => publish({ retry: load })).finally(() => reading.delete(loginId));
      }
    }
    load();
    window.addEventListener("focus", load);
    return () => { cancelled = true; window.removeEventListener("focus", load); };
  }, [client, cwd, ready, scope]);
  return entries.map(entry => {
    const read = snapshot[entry.id];
    const value = entry.available && ids.includes(entry.id) && read && read.cwd === cwd && read.auth === (entry.auth?.status ?? null)
      ? read.value : undefined;
    return { ...entry, details: value?.details, retry: value?.retry };
  });
}
