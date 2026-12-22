import { useSyncExternalStore } from "react";
import { useAgentClient } from "../../agentClient/context";

export function useSessionList() {
  const { sessionList } = useAgentClient();
  const snapshot = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot);
  return { ...snapshot, refresh: sessionList.refresh };
}
