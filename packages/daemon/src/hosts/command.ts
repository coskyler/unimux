import { setTimeout as delay } from "node:timers/promises";
import { PROTOCOL_VERSION, type HostCatalog } from "@unimux/daemon-protocol";
import { daemonRequest } from "../cli/client.js";
import { configureService } from "./systemd.js";

const usage = "Usage: pnpm host start | install | uninstall | status | on | off | logout";

async function share(dataDir: string): Promise<HostCatalog> {
  let catalog = await daemonRequest("hosts.update", { enabled: true }, dataDir);
  let previous: HostCatalog["connection"];
  while (catalog.enabled && catalog.connection !== "connected") {
    if (catalog.issue) throw new Error(catalog.issue);
    if (catalog.connection === "restricted") throw new Error("Run pnpm host logout and use a personal, untagged device.");
    if (catalog.connection !== previous) {
      previous = catalog.connection;
      if (previous === "signIn") {
        const { url } = await daemonRequest("hosts.signIn", {}, dataDir);
        console.log("Sign in to Tailscale in a browser. Keep this link private.\n" + url);
      } else if (previous === "approval") console.log("Waiting for an admin to approve this device.");
      else console.log("Connecting to Tailscale…");
    }
    await delay(750);
    catalog = await daemonRequest("hosts.list", {}, dataDir);
  }
  if (!catalog.enabled || catalog.sharing) return catalog;
  return daemonRequest("hosts.update", { sharing: true }, dataDir);
}

function description(catalog: HostCatalog) {
  if (!catalog.enabled) return "Tailscale off";
  if (catalog.connection === "signIn") return "sign in required";
  if (catalog.connection === "restricted") return "requires a personal, untagged device";
  if (catalog.connection === "approval") return "waiting for device approval";
  if (catalog.connection !== "connected") return "connecting to Tailscale";
  if (!catalog.sharing) return "remote access off";
  return catalog.listening ? "sharing" : "waiting to share";
}

export async function hostCommand(dataDir: string, args: string[]) {
  const [action] = args;
  if (args.length === 0 || action === "--help") return console.log(usage);
  if (args.length !== 1) throw new Error(usage);
  if (action === "install" || action === "uninstall") {
    if (process.platform !== "linux") throw new Error("Use the installed desktop app for login startup, or run pnpm host start.");
    await configureService(action === "install");
    return console.log(action === "install" ? "Enabled unimux-host.service for this user." : "Removed unimux-host.service.");
  }
  let catalog: HostCatalog;
  switch (action) {
    case "status": catalog = await daemonRequest("hosts.refresh", {}, dataDir); break;
    case "on": catalog = await share(dataDir); break;
    case "off": catalog = await daemonRequest("hosts.update", { enabled: false }, dataDir); break;
    case "logout": catalog = await daemonRequest("hosts.signOut", {}, dataDir); break;
    default: throw new Error(usage);
  }
  console.log(catalog.local.name + " — " + description(catalog));
  if (catalog.issue) console.log(catalog.issue);
  if (catalog.sharingIssue) console.log(catalog.sharingIssue);
  for (const peer of catalog.peers) {
    console.log(peer.name + " — " + (!peer.online ? "offline" : peer.version === PROTOCOL_VERSION ? "online" : "different version"));
  }
}
