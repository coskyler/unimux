import { useContext, useEffect, useState } from "react";
import type { QuotaWindow } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { Button } from "../design/Button";
import { Tooltip } from "../design/Tooltip";
import { AccountsContext } from "./Providers";
import { ProviderIcon } from "./icons";

export function ProviderUsage() {
  const accounts = useContext(AccountsContext);
  if (!accounts) return null;
  return accounts.entries.filter(entry => accounts.selected.includes(entry.id)).map(entry => {
    const status = !accounts.ready ? "Offline" : !entry.available ? "Unavailable" : undefined;
    const needsSignIn = ["signed_out", "signing_in", "failed"].includes(entry.auth?.status ?? "");
    if (!status && !needsSignIn) return <UsageMeter key={entry.id} provider={entry.id} name={entry.name} />;
    return <section className="provider-summary" key={entry.id} aria-label={entry.name}>
      <ProviderIcon provider={entry.id} size={14} />
      {status ?? <Button variant="ghost" className="provider-sign-in" aria-label={`Sign in to ${entry.name}`}
        onClick={() => accounts.signIn(entry.id)}>Sign in</Button>}
    </section>;
  });
}

function UsageMeter({ provider, name }: { provider: string; name: string }) {
  const client = useAgentClient();
  const [windows, setWindows] = useState<QuotaWindow[]>();
  useEffect(() => {
    let stop: (() => void) | undefined;
    function syncVisibility() {
      if (document.hidden) {
        stop?.();
        stop = undefined;
      } else {
        stop ??= client.watchUsage(provider, setWindows);
      }
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => { document.removeEventListener("visibilitychange", syncVisibility); stop?.(); };
  }, [client, provider]);
  const details = windows?.length ? <QuotaDetails name={name} windows={windows} /> : undefined;
  return <Tooltip content={details} placement="bottom">
    <section className="provider-summary" aria-label={name} tabIndex={details ? 0 : undefined}>
      <ProviderIcon provider={provider} size={14} />
      {details ? <div className="provider-meters">
        {windows?.filter(row => !row.bucket).map(row => <div className="provider-quota" key={row.label}>
          <progress className="usage-progress" data-warning={row.used >= 80 || undefined}
            aria-label={`${name} ${row.label} usage`} max={100} value={row.used} />
          <span>{Math.round(row.used)}%</span><span>{row.label === "Weekly" ? "wk" : "sess"}</span>
        </div>)}
      </div> : windows ? "Usage unavailable" : "Loading…"}
    </section>
  </Tooltip>;
}

function QuotaDetails({ name, windows }: { name: string; windows: QuotaWindow[] }) {
  const groups = new Map<string | undefined, QuotaWindow[]>();
  for (const row of windows) {
    const id = row.bucket?.id;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return <div className="provider-limits">
    {[...groups].map(([id, rows]) => <section key={id ?? ""}>
      <strong>{rows[0]!.bucket?.name ?? name}</strong>
      {rows.map(row => <div className="provider-limit" key={row.label}>
        <span>{row.label}</span><span>{Math.round(row.used)}%</span>
        {row.resetsAt && <small>Resets {new Date(row.resetsAt).toLocaleString()}</small>}
      </div>)}
    </section>)}
  </div>;
}
