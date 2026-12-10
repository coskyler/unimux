import { useEffect, useState } from "react";
import type { ProviderStatus } from "@unimux/daemon-protocol";
import { useAgentClient, useAgentConnection } from "../agentClient/context";
import { builtInProviders } from "./icons";
import { useSelectedProviders } from "./preferences";

export function useProviderList() {
  const client = useAgentClient();
  const ready = useAgentConnection().phase === "ready";
  const [entries, setEntries] = useState<ProviderStatus[]>(() => builtInProviders.map(p => ({ ...p, available: false })));
  const [listSettled, setListSettled] = useState(false);
  const selected = useSelectedProviders(entries.map(entry => entry.id));
  useEffect(() => client.retain(), [client]);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void client.providers().then(items => {
      if (current) setEntries(items);
    }).catch(() => {}).finally(() => { if (current) setListSettled(true); });
    return () => { current = false; };
  }, [client, ready]);
  return { entries, ready, listSettled, selected };
}
