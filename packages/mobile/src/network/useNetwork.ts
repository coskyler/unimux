import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "@unimux/ui/chat";
import { network, openLink, type NetworkView } from "../native";

const preference = "unimux.mobile.tailscale";
type Wake = "refresh" | "restart";

function optedIn() {
  try { return localStorage.getItem(preference) === "on"; }
  catch { return false; }
}

// Retain the screen and its drafts across an outage, never gateway authority.
function snapshot(previous: NetworkView | undefined, next: NetworkView): NetworkView {
  return next.state === "connecting" && previous?.owner ? {
    ...next, owner: previous.owner, peers: previous.peers.map(peer => ({ ...peer, online: false })),
  } : next;
}

export function useNetwork() {
  const [enabled, setEnabled] = useState(optedIn);
  const [view, setView] = useState<NetworkView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const wake = useRef<(action: Wake) => void>(() => {});
  const refresh = useCallback(() => wake.current("refresh"), []);
  const recover = useCallback((failures: number) => wake.current(failures >= 3 ? "restart" : "refresh"), []);

  useEffect(() => {
    const changed = () => {
      setVisible(!document.hidden);
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("pageshow", changed);
    window.addEventListener("online", changed);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("pageshow", changed);
      window.removeEventListener("online", changed);
    };
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    let active = true, pending = false, started = false;
    let requested: Wake | undefined;
    let restartAfter = 0;
    let timer: ReturnType<typeof setTimeout>;
    // Native discovery watches the network. Sample its in-memory snapshot
    // only while visible, independently of sessions and the settings sheet.
    async function read() {
      if (!active || pending || document.hidden) return;
      clearTimeout(timer);
      pending = true;
      const action = !started ? "start" : requested ?? "status";
      requested = undefined;
      if (action === "restart") {
        // Back off if a persistently advertised host is refusing handshakes.
        restartAfter = Date.now() + 60_000;
        setView(previous => snapshot(previous, { state: "connecting", peers: [] }));
      }
      let delay = 2500;
      try {
        const next = await network(action);
        if (!active) return;
        started = true;
        setView(previous => snapshot(previous, next));
        if (action !== "status") setError(undefined);
        if (next.state !== "signIn") setOpened(false);
        if (next.state !== "connected" || action !== "status") delay = 750;
      } catch (e) {
        if (!active) return;
        setError(errorText(e));
        started = false;
        delay = 5000;
      } finally {
        pending = false;
        if (active && !document.hidden) timer = setTimeout(read, requested ? 0 : delay);
      }
    }
    wake.current = action => {
      if (requested !== "restart") requested = action === "restart" && Date.now() < restartAfter ? "refresh" : action;
      void read();
    };
    void read();
    return () => { active = false; clearTimeout(timer); wake.current = () => {}; };
  }, [enabled]);

  async function run(action: "on" | "stop" | "logout" | "login") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action === "login") {
        if (!enabled) return;
        const link = await network("login");
        await openLink(link);
        setOpened(true);
      } else if (action === "on") {
        localStorage.setItem(preference, "on");
        setEnabled(true);
      } else {
        // Storage failure must never keep this device connected.
        setEnabled(false);
        setOpened(false);
        setView(undefined);
        try { localStorage.removeItem(preference); }
        catch { setError("Could not save this setting. Tailscale may start when you reopen Unimux."); }
        await network(action);
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return { enabled, view, visible, busy, opened, error, run, refresh, recover };
}

export type Network = ReturnType<typeof useNetwork>;
