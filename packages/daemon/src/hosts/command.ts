import { PROTOCOL_VERSION } from "@unimux/daemon-protocol";
import { daemonRequest } from "../cli/client.js";
import { configureService } from "./systemd.js";

const usage = "Usage: pnpm host start | install | uninstall | status | on | off";

export async function hostCommand(dataDir: string, args: string[]) {
  const [action] = args;
  if (args.length === 0 || action === "--help") return console.log(usage);
  if (args.length !== 1) throw new Error(usage);
  if (action === "install" || action === "uninstall") {
    if (process.platform !== "linux") throw new Error("Use the installed desktop app for login startup, or run pnpm host start.");
    await configureService(action === "install");
    return console.log(action === "install" ? "Enabled unimux-host.service for this user." : "Removed unimux-host.service.");
  }
  if (action !== "status" && action !== "on" && action !== "off") throw new Error(usage);
  let catalog = action === "status" ? await daemonRequest("hosts.refresh", {}, dataDir)
    : await daemonRequest("hosts.update", { enabled: action === "on" }, dataDir);
  if (action === "on" && !catalog.sharing) {
    catalog = await daemonRequest("hosts.update", { sharing: true }, dataDir);
  }
  const state = !catalog.enabled ? "Tailscale off" : !catalog.sharing ? "remote access off" : catalog.listening ? "sharing" : "waiting for Tailscale";
  console.log(catalog.local.name + " — " + state);
  if (catalog.issue) console.log(catalog.issue);
  if (catalog.sharingIssue) console.log(catalog.sharingIssue);
  for (const peer of catalog.peers) {
    console.log(peer.name + " — " + (!peer.online ? "offline" : peer.version === PROTOCOL_VERSION ? "online" : "different version"));
  }
}
