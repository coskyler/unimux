import { shortcutGroups } from "../shortcuts/catalog";
import { bindingLabel } from "../shortcuts/commands";
import { SettingsGroup, SettingsRow, SettingsSection } from "./Layout";

export default function Shortcuts() {
  return shortcutGroups.map(group =>
    <SettingsSection title={group.label} key={group.label}>
      <SettingsGroup>{Object.entries(group.commands).map(([id, command]) =>
        <SettingsRow key={id} label={command.label}><kbd>{bindingLabel(command.binding)}</kbd></SettingsRow>
      )}</SettingsGroup>
    </SettingsSection>);
}
