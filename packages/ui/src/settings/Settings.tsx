import { Bot, Keyboard, Palette, Plug } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "../design/Button";
import { ProviderChecklist } from "../providers/ProviderChecklist";
import { shortcutGroups } from "../shortcuts/catalog";
import { bindingLabel, bindShortcuts } from "../shortcuts/commands";
import { getDesktopShell } from "../desktopShell";
import { rememberSection } from "./host";
import { Updates } from "./Updates";
import { AgentSettings } from "./AgentSettings";
import { ThemePicker } from "./ThemePicker";

const sections = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "providers", label: "Providers", icon: Plug },
  { id: "agents", label: "Agents", icon: Bot },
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
    <section className="settings-shortcuts" key={group.label}>
      <h2>{group.label}</h2>
      <dl className="settings-list">{Object.entries(group.commands).map(([id, command]) =>
        <div className="settings-row" key={id}>
          <dt>{command.label}</dt><dd><kbd>{bindingLabel(command.binding)}</kbd></dd>
        </div>)}</dl>
    </section>);
}

export function Settings() {
  const section = useSyncExternalStore(observeSection, currentSection);
  const [error, setError] = useState("");
  useEffect(() => { void rememberSection(section.id).catch(e => setError(String(e))); }, [section]);
  useEffect(() => {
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
    <section className="settings-page scroll-y" aria-labelledby="section-heading">
      <h1 id="section-heading">{section.label}</h1>
      {section.id === "appearance" && <><ThemePicker /><Updates /></>}
      {section.id === "providers" && <ProviderChecklist />}
      {section.id === "agents" && <AgentSettings />}
      {section.id === "shortcuts" && <Shortcuts />}
      {error && <p role="alert">{error}</p>}
    </section>
  </main>;
}
