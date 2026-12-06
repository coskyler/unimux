import { useEffect, useState } from "react";
import type { ProviderDetails } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import type { Catalog } from "./Providers";

type Details = { details?: ProviderDetails; error?: string };

/** A catalog belongs to a provider and working directory, not to an account row. */
export function useProviderCatalogs(entries: Catalog[], ids: string[], cwd: string | undefined, ready: boolean) {
  const client = useAgentClient();
  const scope = JSON.stringify(entries.filter(p => p.available && ids.includes(p.id)).map(p => [p.id, p.auth?.status]));
  const [snapshot, setSnapshot] = useState<{ cwd: string; scope: string; providers: Record<string, Details> }>();
  useEffect(() => {
    if (!cwd || !ready) return;
    let cancelled = false;
    const providers: [string, unknown][] = JSON.parse(scope);
    const reading = new Set<string>();
    const fetched = new Map<string, number>();
    setSnapshot({ cwd, scope, providers: {} });
    function load() {
      for (const [provider] of providers) {
        if (reading.has(provider) || Date.now() - (fetched.get(provider) ?? 0) < 45_000) continue;
        reading.add(provider);
        const publish = (value: Details) => {
          if (!cancelled) setSnapshot(current => current && current.cwd === cwd && current.scope === scope ?
            { ...current, providers: { ...current.providers, [provider]: value } } : current);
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
  return entries.map(entry => ({
    ...entry, details: undefined as ProviderDetails | undefined, error: undefined as string | undefined,
    ...(snapshot?.cwd === cwd && snapshot?.scope === scope ? snapshot.providers[entry.id] : undefined),
  }));
}
