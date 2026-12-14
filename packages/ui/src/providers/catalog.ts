import { useEffect, useState } from "react";
import type { ProviderDetails } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import type { Catalog } from "./Providers";

type Details = { details?: ProviderDetails; error?: string };
type CatalogRead = { cwd: string; auth: string | null; value: Details };

/** A catalog belongs to a provider and working directory, not to an account row. */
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
      for (const [provider, auth] of providers) {
        const read = current[provider];
        if (read?.cwd === cwd && read.auth === auth && read.value.details) retained[provider] = read;
      }
      return retained;
    });
    function load() {
      for (const [provider, auth] of providers) {
        if (reading.has(provider) || Date.now() - (fetched.get(provider) ?? 0) < 45_000) continue;
        reading.add(provider);
        const publish = (value: Details) => {
          if (!cancelled) setSnapshot(current => ({ ...current, [provider]: { cwd: cwd!, auth, value } }));
        };
        void client.request("provider.details", { provider, cwd: cwd! }).then(details => {
          fetched.set(provider, Date.now()); publish({ details });
        }, error => publish({ error: errorText(error) })).finally(() => reading.delete(provider));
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
    return { ...entry, details: value?.details, error: value?.error };
  });
}
