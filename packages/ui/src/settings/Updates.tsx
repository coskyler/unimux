import { SettingsSection, SettingsGroup, SettingsRow } from "./Layout";
import { useEffect, useState } from "react";
import { Button } from "../design/Button";
import { getDesktopShell } from "../desktopShell";

export function Updates() {
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<"check" | "restart">();
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const host = getDesktopShell();
    if (!host) return;
    let live = true;
    const release = host.listen("desktop-update-ready", v => {
      if (!live) return;
      setEnabled(true);
      setError("");
      setVersion(v);
    });
    void host.invoke<{version: string | null} | null>("desktop_update_status", {checkNow: false})
      .then(status => { if (live && status) { setEnabled(true); if (status.version) setVersion(status.version); } })
      .catch(e => { if (live) { setEnabled(true); setError(String(e)); } });
    return () => { live = false; void release.then(stop => stop()); };
  }, []);
  if (!enabled) return null;
  async function act() {
    const host = getDesktopShell()!;
    setBusy(version ? "restart" : "check");
    setError("");
    setChecked(false);
    try {
      if (version) await host.invoke("desktop_restart_to_update");
      else {
        const status = await host.invoke<{version: string | null}>("desktop_update_status", {checkNow: true});
        if (status.version) setVersion(status.version);
        setChecked(true);
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(undefined); }
  }
  return <SettingsSection title="App updates">
    <SettingsGroup>
      <SettingsRow label="Unimux" description={version && `Version ${version} is ready. Restarting ends active agent work.`}>
        <Button variant={version ? "primary" : "secondary"} disabled={!!busy} onClick={() => void act()}>
          {busy === "check" ? "Checking…" : busy === "restart" ? "Restarting…" : version ? "Restart to update" : "Check for updates"}
        </Button>
      </SettingsRow>
    </SettingsGroup>
    {error && <p role="alert">{error}</p>}
    {checked && !version && <p role="status">You’re up to date.</p>}
  </SettingsSection>;
}
