import { ChevronDown, ListChecks } from "lucide-react";
import { useCallback, useContext, useEffect, useState } from "react";
import type { QuotaWindow } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { Button, IconButton } from "../design/Button";
import { above, ChoicePicker } from "../design/ChoicePicker";
import { PopupSurface, type PopupAnchor } from "../design/PopupMenu";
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
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const close = useCallback(() => setAnchor(undefined), []);
  const general = windows?.filter(window => !window.bucket) ?? [];
  const scoped = windows?.filter(window => window.bucket) ?? [];
  useEffect(() => { if (!scoped.length) close(); }, [scoped.length, close]);
  if (!windows?.length) return <small>{windows ? "Usage unavailable" : "Loading…"}</small>;
  const groups = new Map<string, QuotaWindow[]>();
  for (const window of scoped) {
    const id = window.bucket!.id;
    const group = groups.get(id);
    if (group) group.push(window);
    else groups.set(id, [window]);
  }
  return <>
    {general.map(window => <QuotaRow key={window.label} name={name} window={window}/>)}
    {!!scoped.length && <Button variant="ghost" className="provider-model-limits" aria-label={`${name} model limits`} aria-expanded={!!anchor}
      onClick={event => setAnchor(anchor ? undefined : above(event.currentTarget))}>Model limits <ChevronDown size={12} aria-hidden="true"/></Button>}
    {anchor && <PopupSurface anchor={anchor} label={`${name} model limits`} onClose={close} className="provider-quota-popup">
      <div className="choice-group">Model limits</div>
      {[...groups].map(([id, rows]) => <section key={id}>
        <span>{rows[0]!.bucket!.name}</span>{rows.map(window => <QuotaRow key={window.label} name={`${name} ${window.bucket!.name}`} window={window} expanded/>)}
      </section>)}
    </PopupSurface>}
  </>;
}

function QuotaRow({ name, window, expanded }: { name: string; window: QuotaWindow; expanded?: boolean }) {
  return <div className="provider-quota" tabIndex={0} title={window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : undefined}>
    <progress className="usage-progress" aria-label={`${name} ${window.label} usage`} max={100} value={window.used} />
    <span>{Math.round(window.used)}%</span><span>{expanded ? window.label : window.label === "Weekly" ? "wk" : "sess"}</span>
  </div>;
}
