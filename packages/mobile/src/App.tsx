import { useState } from "react";
import { Laptop, Settings as Gear } from "lucide-react";
import { Button, IconButton } from "@unimux/ui/design";
import { Settings } from "./Settings";
import { useNetwork } from "./network/useNetwork";

export function App() {
  const net = useNetwork();
  const [settings, showSettings] = useState(false);
  const open = () => showSettings(true);
  const connected = net.view?.state === "connected";
  return <>
    <main className="screen">
      <header className="bar"><h1>Chats</h1><IconButton aria-label="Settings" onClick={open}><Gear/></IconButton></header>
      <div className="empty">
        <Laptop size={38} strokeWidth={1.5}/>
        <h2>{connected ? "No hosts found" : "Connect a computer"}</h2>
        <p>{net.error || (connected ? "Enable remote access in Unimux on your computer." :
          "Start and resume chats on your computers with Tailscale.")}</p>
        <Button variant="primary" shape="pill" onClick={open}>{net.enabled ? "Connection settings" : "Set up Tailscale"}</Button>
      </div>
    </main>
    {settings && <Settings net={net} close={() => showSettings(false)}/>}
  </>;
}
