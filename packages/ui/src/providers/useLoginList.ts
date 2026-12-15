import { useEffect, useState } from "react";
import type { LoginStatus } from "@unimux/daemon-protocol";
import { useAgentClient, useAgentConnection } from "../agentClient/context";
import { errorText } from "../agentClient/client";

export function useLoginList() {
  const client = useAgentClient();
  const ready = useAgentConnection().phase === "ready";
  const [entries, setEntries] = useState<LoginStatus[]>([]);
  const [listSettled, setListSettled] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => client.retain(), [client]);
  useEffect(() => {
    if (!ready) return;
    let revision = 0;
    function read() {
      const request = ++revision;
      void client.loadLogins().then(items => {
        if (revision !== request) return;
        setEntries(items);
        setError(undefined);
      }, e => { if (revision === request) setError(errorText(e)); })
        .finally(() => { if (revision === request) setListSettled(true); });
    }
    const stop = client.onLoginsChanged(read);
    read();
    return () => { revision++; stop(); };
  }, [client, ready]);
  const selected = client.enabledLogins ?? [];
  return { entries, ready, listSettled, selected, error };
}
