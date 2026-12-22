import { useEffect, useRef, useState } from "react";
import { errorText } from "@unimux/ui/chat";
import { network, openLink, type NetworkView } from "../native";

const preference = "unimux.mobile.tailscale";

export function useNetwork() {
  const [enabled, setEnabled] = useState(() => localStorage.getItem(preference) === "on");
  const [view, setView] = useState<NetworkView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(() => {
    const changed = () => {
      setVisible(!document.hidden);
      if (!document.hidden) refreshRef.current();
    };
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("pageshow", changed);
    window.addEventListener("online", changed);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("pageshow", changed);
      window.removeEventListener("online", changed);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true, pending = false, started = false, refresh = false;
    let timer: ReturnType<typeof setTimeout>;
    // Native discovery watches the network. Sample its in-memory snapshot
    // only while visible, independently of sessions and the settings sheet.
    async function read() {
      if (!active || pending || document.hidden) return;
      clearTimeout(timer);
      pending = true;
      const action = !started ? "start" : refresh ? "refresh" : "status";
      refresh = false;
      let delay = 2500;
      try {
        const next = await network(action);
        if (!active) return;
        started = true;
        // Keep the last list and active draft mounted across an outage, but
        // never reuse the old gateway or display chats after an account change.
        setView(previous => next.state === "connecting" && previous?.owner ? {
          ...next, owner: previous.owner, peers: previous.peers.map(peer => ({ ...peer, online: false })),
        } : next);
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
        if (active && !document.hidden) timer = setTimeout(read, refresh ? 0 : delay);
      }
    }
    refreshRef.current = () => { refresh = true; void read(); };
    void read();
    return () => { active = false; clearTimeout(timer); refreshRef.current = () => {}; };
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
      } else {
        const on = action === "on";
        localStorage.setItem(preference, on ? "on" : "off");
        setEnabled(on);
        setOpened(false);
        setView(undefined);
        if (!on) await network(action);
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return { enabled, view, visible, busy, opened, error, run, refresh: () => refreshRef.current() };
}

export type Network = ReturnType<typeof useNetwork>;
