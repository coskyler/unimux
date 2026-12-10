import { ProviderIcon } from "./icons";
import { toggleProvider } from "./preferences";
import { useProviderList } from "./useProviderList";

export function ProviderChecklist() {
  const { entries, selected } = useProviderList();
  return <div className="settings-list">
    {entries.map(({ id, name }) => <label key={id} className="settings-row settings-provider">
      <ProviderIcon provider={id} size={18} />
      <span>{name}</span>
      <input type="checkbox" checked={selected.includes(id)}
        onChange={() => toggleProvider(id, entries.map(entry => entry.id))} />
    </label>)}
  </div>;
}
