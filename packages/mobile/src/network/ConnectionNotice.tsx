import { useEffect, useState } from "react";
import { LoaderCircle, WifiOff } from "lucide-react";
import type { PeerHost } from "@unimux/daemon-protocol";
import { peerIssue, useAgentConnection } from "@unimux/ui/chat";
import { unverifiedHost } from "./transport";

export function ConnectionNotice({ host, error, fallback }: { host: PeerHost; error?: string; fallback?: string }) {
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

  const issue = !interrupted ? error : connection.error === unverifiedHost ? unverifiedHost :
    !host.online ? "Host is offline" : peerIssue(host);
  if (interrupted ? !show : !issue) return fallback && <span>{fallback}</span>;
  return <div className="connection-notice" role="status">
    {issue ? <WifiOff size={15}/> : <LoaderCircle size={15} className="connecting"/>}
    <span>{issue ?? "Reconnecting…"}</span>
  </div>;
}
