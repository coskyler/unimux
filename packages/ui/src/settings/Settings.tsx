import { SettingsPage, SettingsGroup, SettingsSection, SettingsRow } from "./Layout";
import { Bot, Keyboard, Palette, Plug, Server, SlidersHorizontal } from "lucide-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button } from "../design/Button";
import { shortcutGroups } from "../shortcuts/catalog";
import { bindingLabel, bindShortcuts } from "../shortcuts/commands";
import { getDesktopShell } from "../desktopShell";
import { rememberSection } from "./host";
import { Updates } from "./Updates";
import { ThemePicker } from "./ThemePicker";

const sections = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "providers", label: "Providers", icon: Plug },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "hosts", label: "Hosts", icon: Server },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
] as const;

function observeSection(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

function currentSection() {
  return sections.find(item => item.id === location.hash.slice(1)) ?? sections[0];
}

function Shortcuts() {
  return shortcutGroups.map(group =>
    <SettingsSection title={group.label} key={group.label}>
      <SettingsGroup>{Object.entries(group.commands).map(([id, command]) =>
        <SettingsRow key={id} label={command.label}><kbd>{bindingLabel(command.binding)}</kbd></SettingsRow>
      )}</SettingsGroup>
    </SettingsSection>);
}

function DaemonSettings({ section }: { section: "agents" | "providers" | "hosts" }) {
  const [panel, setPanel] = useState<ReactNode>();
  useEffect(() => {
    const load = section === "hosts"
      ? import("./Hosts").then(({ HostSettings }) => <HostSettings />)
      : import("./AccountSettings").then(({ AccountSettings }) => <AccountSettings section={section} />);
    void load.then(setPanel, error => setPanel(<p role="alert">Could not load this section. {String(error)}</p>));
  }, [section]);
  return panel ?? <p role="status">Loading…</p>;
}

export function Settings() {
  const section = useSyncExternalStore(observeSection, currentSection);
  const [error, setError] = useState("");
  useEffect(() => { void rememberSection(section.id).catch(e => setError(String(e))); }, [section]);
  useLayoutEffect(() => {
    const host = getDesktopShell();
    void host?.invoke("desktop_settings_ready").catch(e => setError(String(e)));
    return bindShortcuts({
      closeFocusedTab: () => host ? void host.close().catch(e => setError(String(e))) : window.close(),
      openSettings: () => window.focus(),
      quit: host ? () => void host.quit().catch(e => setError(String(e))) : undefined,
    }, { host });
  }, []);
  return <main className="settings-window">
    <nav className="settings-nav scroll-y" aria-label="Settings">
      {sections.map(item => <Button key={item.id} variant="ghost" className="settings-nav-item"
        aria-current={item === section ? "page" : undefined} onClick={() => { location.hash = item.id; }}>
        <item.icon size={16} aria-hidden="true" />{item.label}
      </Button>)}
    </nav>
    <SettingsPage key={section.id} title={section.label}>
      {section.id === "general" && <Updates />}
      {section.id === "appearance" && <SettingsSection title="Themes"><ThemePicker /></SettingsSection>}
      {(section.id === "providers" || section.id === "agents" || section.id === "hosts") &&
        <DaemonSettings section={section.id} />}
      {section.id === "shortcuts" && <Shortcuts />}
      {error && <p role="alert">{error}</p>}
    </SettingsPage>
  </main>;
}
