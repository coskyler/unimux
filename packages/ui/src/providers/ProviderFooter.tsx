import { ListChecks } from "lucide-react";
import { useCallback, useContext, useEffect, useState } from "react";
import type { QuotaWindow } from "@unimux/agent-protocol";
import { useAgentClient } from "../agentClient/context";
import { Button, IconButton } from "../design/Button";
import { above, ChoicePicker } from "../design/ChoicePicker";
import type { PopupAnchor } from "../design/PopupMenu";
import { AccountsContext } from "./Providers";
import { ProviderIcon } from "./icons";
import { toggleProvider } from "./preferences";

export function ProviderFooter() {
  const accounts = useContext(AccountsContext);
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const close = useCallback(() => setAnchor(undefined), []);
  if (!accounts) return null;
  const { entries, selected, signIn } = accounts;
  return <footer className="provider-footer scroll-y scroll-isolated" aria-label="Providers">
    <IconButton className="provider-selector" title="Select providers" aria-label="Select providers" aria-expanded={!!anchor}
      onClick={e => setAnchor(anchor ? undefined : above(e.currentTarget))}><ListChecks size={13} /></IconButton>
    {anchor && <ChoicePicker anchor={anchor} title="Select providers" choices={entries} selected={selected} multiple
      onPick={id => toggleProvider(id, entries.map(entry => entry.id))} onClose={close} />}
    {entries.filter(e => selected.includes(e.id)).map(e => <section key={e.id} aria-label={e.name}>
      <span className="provider-identity" title={e.name}><ProviderIcon provider={e.id} size={17} /></span>
      <div className="provider-readout">
        {!accounts.ready ? <small>Offline</small> : !e.available ? <small>Unavailable</small> : ["signed_out", "signing_in", "failed"].includes(e.auth?.status ?? "")
        ? <Button variant="ghost" className="provider-sign-in" aria-label={`Sign in to ${e.name}`} onClick={() => signIn(e.id)}>Sign in</Button>
        : <UsageMeter provider={e.id} name={e.name} />}
      </div>
    </section>)}
  </footer>;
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
  if (!windows?.length) return <small>{windows ? "Usage unavailable" : "Loading…"}</small>;
  return windows.map(window => <div key={window.label} className="provider-quota"
    tabIndex={0} title={window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : undefined}>
    <progress aria-label={`${name} ${window.label} usage`} max={100} value={window.used} />
    <span>{Math.round(window.used)}%</span><span>{window.label === "Weekly" ? "wk" : "sess"}</span>
  </div>);
}
