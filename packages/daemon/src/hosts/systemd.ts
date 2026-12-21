import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { managedFile } from "./managed-file.js";

const name = "unimux-host.service";
const marker = "# Managed by pnpm host install\n";

function quote(value: string, command = false) {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid systemd path");
  const escaped = value.replace(/["\\]/g, token => "\\" + token).replaceAll("%", "%%");
  return '"' + (command ? escaped.replaceAll("$", () => "$$") : escaped) + '"';
}

interface Install {
  env: NodeJS.ProcessEnv;
  node: string;
  entry: string;
  systemctl(...args: string[]): Promise<unknown>;
}

export async function configureService(enabled: boolean, options: Install = {
  env: process.env, node: process.execPath, entry: fileURLToPath(new URL("../main.js", import.meta.url)),
  systemctl: (...args) => promisify(execFile)("systemctl", ["--user", ...args]),
}) {
  const { env, node, entry, systemctl } = options;
  const path = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", name);
  const file = await managedFile(path, marker);
  if (!enabled) {
    if (!file.exists) return;
    await systemctl("disable", "--now", name);
    await rm(path);
    await systemctl("daemon-reload");
    return;
  }
  const environment = ["PATH", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "UNIMUX_CODEX_PATH", "UNIMUX_CLAUDE_PATH"]
    .flatMap(key => env[key] ? ["Environment=" + quote(key + "=" + env[key])] : []);
  const unit = [
    "[Unit]", "Description=Unimux headless host", "",
    "[Service]", "ExecStart=" + quote(node, true) + " " + quote(entry, true) + " --headless start",
    ...environment, "Restart=on-failure", "RestartSec=10", "",
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
  await file.save(unit);
  await systemctl("daemon-reload");
  await systemctl("enable", "--now", name);
}
