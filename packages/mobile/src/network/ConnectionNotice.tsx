import { useEffect, useState } from "react";
import { LoaderCircle, WifiOff } from "lucide-react";
import { useAgentConnection } from "@unimux/ui/chat";
import { reconnecting, unverifiedHost } from "./transport";

export function ConnectionNotice({ error, fallback }: { error?: string; fallback?: string }) {
  const connection = useAgentConnection();
  const interrupted = connection.phase !== "ready";
  const [show, setShow] = useState(false);
  // A healthy reconnect often completes in less than the delay. Switching
  // between retry and backoff must not restart it or flash the notice.
  useEffect(() => {
    if (!interrupted) return setShow(false);
    const timer = setTimeout(() => setShow(true), 800);
    return () => clearTimeout(timer);
  }, [interrupted]);

  const problem = connection.phase === "unavailable" || connection.error === unverifiedHost;
  const message = !interrupted ? error : problem ? connection.error : reconnecting;
  if (!message || (interrupted && !show)) return fallback && <span>{fallback}</span>;
  return <div className="connection-notice" role="status">
    {message === reconnecting ? <LoaderCircle size={15} className="connecting"/> : <WifiOff size={15}/>}
    <span>{message}</span>
  </div>;
}
