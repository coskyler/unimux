import { SettingsSection, SettingsGroup, SettingsRow } from "./Layout";
import { useEffect, useState } from "react";
import { Button } from "../design/Button";
import { getDesktopShell } from "../desktopShell";

export function Updates() {
  const [version, setVersion] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const host = getDesktopShell();
    if (!host) return;
    let live = true;
    const release = host.listen("desktop-update-ready", v => { if (live) setVersion(v); });
    void host.invoke<{version: string | null} | null>("desktop_update_status", {checkNow: false})
      .then(status => { if (live && status) { setEnabled(true); if (status.version) setVersion(status.version); } })
      .catch(e => { if (live) setMessage(String(e)); });
    return () => { live = false; void release.then(stop => stop()); };
  }, []);
  if (!enabled && !message) return null;
  async function act() {
    const host = getDesktopShell()!;
    setBusy(true);
    setMessage("");
    try {
      if (version) await host.invoke("desktop_restart_to_update");
      else {
        const status = await host.invoke<{version: string | null}>("desktop_update_status", {checkNow: true});
        if (status.version) setVersion(status.version);
        setMessage(status.version ? "" : "You’re up to date.");
      }
    } catch (e) { setMessage(String(e)); }
    finally { setBusy(false); }
  }
  return <SettingsSection title="App updates">
    <SettingsGroup>
      <SettingsRow label="Unimux" description={version && `Version ${version} is ready. Restarting ends active agent work.`}>
        {enabled && <Button variant={version ? "primary" : "secondary"} disabled={busy} onClick={() => void act()}>
          {version ? busy ? "Restarting…" : "Restart to update" : busy ? "Checking…" : "Check for updates"}
        </Button>}
      </SettingsRow>
    </SettingsGroup>
    {message && <p role="status">{message}</p>}
  </SettingsSection>;
}
