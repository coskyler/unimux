import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { AgentClientContext } from "./context";
import type { HostRegistry } from "./hosts";

const HostContext = createContext<HostRegistry | null>(null);

export function HostProvider({ hosts, children }: { hosts: HostRegistry; children: ReactNode }) {
  useEffect(hosts.start, [hosts]);
  return <HostContext value={hosts}>
    <AgentClientContext value={hosts.local}>{children}</AgentClientContext>
  </HostContext>;
}

export function useHosts() {
  const hosts = useContext(HostContext);
  if (!hosts) throw new Error("Missing host registry");
  return hosts;
}

export function useHostView() {
  const hosts = useHosts();
  return useSyncExternalStore(hosts.listen, hosts.getSnapshot);
}
