import { useRef, useSyncExternalStore } from "react";
import { ChevronsUpDown, Palette, RefreshCw } from "lucide-react";
import { Button, ModalDialog, currentTheme, selectTheme, subscribeTheme, themes } from "@unimux/ui/design";
import { peerIssue } from "@unimux/ui/chat";
import { useSlide } from "./useSlide";
import type { Network } from "./network/useNetwork";

export function Settings({ net, close: dismiss }: { net: Network; close(): void }) {
  const { handle, close } = useSlide("sheet", dismiss);
  const title = useRef<HTMLHeadingElement>(null);
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const { enabled, view, busy, run, error, opened } = net;
  const online = view?.state === "connected";
  const signIn = view?.state === "signIn";
  const detail = signIn ? (opened ? "Finish signing in with your browser." : "Use the same personal account as your computers.")
    : view?.state === "approval" ? "Waiting for an admin to approve this device."
    : view?.state === "restricted" ? "Sign out and use a personal, untagged device."
    : online ? view.account || "Signed in" : error && !view ? "Unable to connect" : "Connecting…";
  return <ModalDialog aria-label="Settings" className="settings-sheet scroll-y" onDismiss={close} initialFocus={title}
    onClick={e => { if (e.target === e.currentTarget && e.clientY < e.currentTarget.getBoundingClientRect().top) close(); }}>
    <header className="bar" ref={handle}>
      <h2 ref={title} tabIndex={-1}>Settings</h2>
      <Button variant="ghost" onClick={close}>Done</Button>
    </header>
    <section>
      <label className="setting-row">
        <Palette size={19}/>Theme
        <span className="palette">{theme}<ChevronsUpDown size={15}/>
          <select aria-label="Theme" value={theme} onChange={e => selectTheme(themes[e.target.selectedIndex]!)}>
            {themes.map(option => <option key={option}>{option}</option>)}
          </select>
        </span>
      </label>
    </section>
    <section>
      <h3>Connection</h3>
      <label className="setting-row">Use Tailscale
        <input type="checkbox" role="switch" {...{ switch: "" }} checked={enabled} disabled={busy}
          onChange={e => void run(e.target.checked ? "on" : "stop")}/>
      </label>
      {enabled && <div className="setting-row">
        <div>Tailscale account<small>{detail}</small></div>
        {signIn ? <Button variant="primary" shape="pill" disabled={busy}
          onClick={() => void run("login")}>{opened ? "Open again" : "Sign in"}</Button>
          : (error || view) && <Button variant="ghost" disabled={busy}
            onClick={() => void run("logout")}>Sign out</Button>}
      </div>}
      {!enabled && <p>Connect directly to your computers using your personal Tailscale account.</p>}
      {(error || view?.issue) && <p role="alert">{error || view?.issue}</p>}
    </section>
    {online && <section>
      <header className="bar"><h3>Hosts</h3>
        <Button variant="ghost" onClick={net.refresh}><RefreshCw size={15}/>Refresh</Button>
      </header>
      {view.peers.map(peer => <div className="setting-row" key={peer.id}>{peer.name}
        <span>{peer.online ? peerIssue(peer) ? "Update required" : "Online" : "Offline"}</span>
      </div>)}
      {!view.peers.length && <p>Enable remote access in Unimux on your computer.</p>}
    </section>}
  </ModalDialog>;
}
