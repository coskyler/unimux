import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../design/Button";
import { getDesktopShell } from "../desktopShell";
import { SettingsGroup, SettingsRow } from "./Layout";

type UpdateStatus = { version: string | null; restarting: boolean };

export default function Updates() {
  const [host] = useState(getDesktopShell);
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<"check" | "restart">();
  const [enabled, setEnabled] = useState(false);
  const restarting = useRef(false);

  const refresh = useCallback(async (checkNow: boolean) => {
    if (!host) return;
    try {
      const status = await host.invoke<UpdateStatus | null>("desktop_update_status", { checkNow });
      if (!status) return;
      setEnabled(true);
      setVersion(status.version);
      setChecked(checkNow);
      restarting.current = status.restarting;
    } catch (e) {
      setEnabled(true);
      setError(String(e));
    } finally {
      setBusy(restarting.current ? "restart" : undefined);
    }
  }, [host]);

  const cancelled = useCallback((reason: unknown) => {
    if (!restarting.current) return;
    restarting.current = false;
    setError(String(reason));
    void refresh(false);
  }, [refresh]);

  useEffect(() => {
    if (!host) return;
    let live = true;
    const subscriptions = [
      host.listen("desktop-update-ready", version => {
        if (!live) return;
        setError("");
        setVersion(version);
      }),
      host.listen("desktop-quit-cancelled", reason => { if (live) cancelled(reason); }),
    ];
    void Promise.all(subscriptions).then(() => { if (live) void refresh(false); })
      .catch(e => { if (live) setError(String(e)); });
    return () => {
      live = false;
      for (const release of subscriptions) void release.then(stop => stop(), () => {});
    };
  }, [host, cancelled, refresh]);

  async function act() {
    if (!host || busy) return;
    setError("");
    setChecked(false);
    setBusy(version ? "restart" : "check");
    if (!version) return refresh(true);
    // The command starts a workspace save. Only a cancellation returns control to Settings.
    restarting.current = true;
    try { await host.invoke("desktop_restart_to_update"); }
    catch (e) { cancelled(e); }
  }

  return <>
    <SettingsGroup>
      <SettingsRow label="Unimux" description={version && `Version ${version} is ready. Restarting ends active agent work.`}>
        <Button variant={version ? "primary" : "secondary"} disabled={!enabled || !!busy} onClick={() => void act()}>
          {busy === "check" ? "Checking…" : busy === "restart" ? "Restarting…" : version ? "Restart to update" : "Check for updates"}
        </Button>
      </SettingsRow>
    </SettingsGroup>
    {error && <p role="alert">{error}</p>}
    {checked && !version && <p role="status">You’re up to date.</p>}
  </>;
}
