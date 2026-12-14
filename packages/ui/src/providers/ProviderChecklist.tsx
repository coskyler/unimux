import { SettingsGroup, SettingsRow } from "../settings/Layout";
import { ProviderIcon } from "./icons";
import { toggleProvider } from "./preferences";
import { useProviderList } from "./useProviderList";

export function ProviderChecklist() {
  const { entries, selected } = useProviderList();
  return <SettingsGroup>
    {entries.map(({ id, name }) => <SettingsRow field key={id} label={<span className="settings-provider">
      <ProviderIcon provider={id} size={18} />
      {name}</span>}>
      <input type="checkbox" checked={selected.includes(id)}
        onChange={() => toggleProvider(id, entries.map(entry => entry.id))} />
    </SettingsRow>)}
  </SettingsGroup>;
}
