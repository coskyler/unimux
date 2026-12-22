import { SettingsLoading, SettingsGroup, SettingsRow } from "./Layout";
import { AccountSettings } from "./AccountSettings";
import "../design/popup.css";
import { ProviderIcon } from "../providers/icons";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ProviderStatus, TitleModelSettings } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { Button } from "../design/Button";
import { Tooltip } from "../design/Tooltip";
import { ChoicePicker } from "../design/ChoicePicker";
import type { PopupAnchor } from "../design/PopupMenu";
import { useAccounts } from "../providers/Providers";

function TitleModelRow({ provider, online }: { provider: ProviderStatus; online: boolean }) {
  const client = useAgentClient();
  const [settings, setSettings] = useState<TitleModelSettings>();
  const [error, setError] = useState<"load" | "save">();
  const [saving, setSaving] = useState(false);
  const [anchor, setAnchor] = useState<PopupAnchor>();
  const available = online && provider.available;
  const close = useCallback(() => setAnchor(undefined), []);

  useEffect(() => {
    setError(undefined);
    if (!available) {
      setSettings(undefined);
      setAnchor(undefined);
      return;
    }
    let current = true;
    void client.request("login.titleModel", { loginId: provider.id }).then(
      result => { if (current) setSettings(result); },
      () => { if (current) { setSettings(undefined); setError("load"); } },
    );
    return () => { current = false; };
  }, [client, provider.id, available]);

  async function select(model: string) {
    close();
    setSaving(true);
    setError(undefined);
    try {
      setSettings(await client.request("login.titleModel", { loginId: provider.id, model }));
    } catch { setError("save"); }
    finally { setSaving(false); }
  }

  const name = settings?.models.find(m => m.id === settings.model)?.name ?? settings?.model;
  const pending = available && !settings && error !== "load";
  return <>
    <SettingsRow icon={<ProviderIcon loginId={provider.id}/>} label={provider.name}>
      <Tooltip content={name}>
        <Button className="title-model" variant="ghost" size="compact" disabled={!available || !settings?.models.length || saving}
          aria-label={`${provider.name} title model`} aria-haspopup="dialog" aria-expanded={!!anchor}
          onClick={event => {
            const element = event.currentTarget;
            setAnchor(anchor ? undefined : { element, placement: "below" });
          }}>
          {pending ? <SettingsLoading/> : <span>{name ?? "Unavailable"}</span>}
          {settings && <ChevronDown size={12} aria-hidden="true"/>}
        </Button>
      </Tooltip>
      {anchor && settings && <ChoicePicker title={`${provider.name} title model`} anchor={anchor}
        choices={settings.models} selected={[settings.model]} onPick={select} onClose={close}/>}
    </SettingsRow>
    {available && error === "save" && <div role="alert">Couldn’t save the title model.</div>}
  </>;
}

export default function AgentSettings() {
  return <AccountSettings><TitleModels/></AccountSettings>;
}

function TitleModels() {
  const { entries, selected, ready } = useAccounts();
  return <>
    <SettingsGroup>{entries.filter(provider => selected.includes(provider.id)).map(provider =>
      <TitleModelRow key={provider.id} provider={provider} online={ready}/>)}</SettingsGroup>
    {selected.length === 0 && <p>No providers selected.</p>}
  </>;
}
