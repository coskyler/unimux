import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ProviderStatus, TitleModelSettings } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { errorText } from "../agentClient/client";
import { Button } from "../design/Button";
import { ChoicePicker } from "../design/ChoicePicker";
import type { PopupAnchor } from "../design/PopupMenu";
import { useProviderList } from "../providers/useProviderList";

function TitleModelRow({ provider, online }: { provider: ProviderStatus; online: boolean }) {
  const client = useAgentClient();
  const [settings, setSettings] = useState<TitleModelSettings>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const available = online && provider.available;
  const close = useCallback(() => setAnchor(undefined), []);

  useEffect(() => {
    if (!available) {
      setSettings(undefined);
      setAnchor(undefined);
      return;
    }
    setError("");
    let current = true;
    void client.request("provider.titleModel", { provider: provider.id }).then(
      result => { if (current) setSettings(result); },
      reason => { if (current) setError(errorText(reason)); },
    );
    return () => { current = false; };
  }, [client, provider.id, available]);

  async function select(model: string) {
    close();
    setSaving(true);
    try {
      setSettings(await client.request("provider.titleModel", { provider: provider.id, model }));
      setError("");
    } catch (reason) { setError(errorText(reason)); }
    finally { setSaving(false); }
  }

  return <>
    <div className="settings-row">
      <dt>{provider.name}</dt>
      <dd><Button variant="ghost" disabled={!available || !settings?.models.length || saving}
        aria-label={`${provider.name} title model`} aria-haspopup="dialog" aria-expanded={!!anchor}
        onClick={event => {
          const element = event.currentTarget;
          const rect = element.getBoundingClientRect();
          setAnchor(anchor ? undefined : { element, x: rect.left, y: rect.bottom });
        }}>
        {settings?.models.find(m => m.id === settings.model)?.name ?? settings?.model ?? (available && !error ? "Loading…" : "Unavailable")}
        <ChevronDown size={12} aria-hidden="true"/>
      </Button></dd>
      {anchor && settings && <ChoicePicker title={`${provider.name} title model`} anchor={anchor}
        choices={settings.models} selected={[settings.model]} searchable onPick={select} onClose={close}/>}
    </div>
    {error && <div role="alert">{error}</div>}
  </>;
}

export function AgentSettings() {
  const { entries, selected, ready } = useProviderList();
  return <section className="settings-shortcuts">
    <h2>Session title model</h2>
    <dl className="settings-list">{entries.filter(provider => selected.includes(provider.id)).map(provider =>
      <TitleModelRow key={provider.id} provider={provider} online={ready}/>)}</dl>
    {selected.length === 0 && <p>No providers selected.</p>}
  </section>;
}
