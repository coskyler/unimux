import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Button } from "../design/Button";
import { getDesktopShell } from "../desktopShell";
import { bindShortcuts } from "../shortcuts/commands";
import { rememberSection } from "./host";
import { SettingsPage } from "./Layout";
import { sections } from "./Sections";

function observeSection(listener: () => void) {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

function currentSection() {
  return sections.find(item => item.id === location.hash.slice(1)) ?? sections[0];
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
      {section.content}
      {error && <p role="alert">{error}</p>}
    </SettingsPage>
  </main>;
}
