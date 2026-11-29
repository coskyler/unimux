import { createContext, useContext, useSyncExternalStore } from "react";
import type { AgentClient } from "./client";

export const AgentClientContext = createContext<AgentClient | null>(null);

export function useAgentClient() {
  const client = useContext(AgentClientContext);
  if (!client) throw new Error("Agent client is unavailable.");
  return client;
}

export function useAgentConnection() {
  const client = useAgentClient();
  return useSyncExternalStore(client.listen, client.getConnection);
}
