import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { managedFile } from "./managed-file.js";

const label = "app.unimux.release.daemon";

function xml(value: string) {
  return "<string>" + value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</string>";
}

export async function macStart(enabled: boolean, options: {
  home: string; node: string; entry: string; stateHome?: string;
}) {
  const { home, node, entry, stateHome } = options;
  const path = join(home, "Library", "LaunchAgents", label + ".plist");
  const file = await managedFile(path, '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Managed by Unimux -->\n');
  if (!enabled) {
    if (file.exists) await rm(path);
    return;
  }
  await file.save([
    '<plist version="1.0"><dict>',
    "<key>Label</key>" + xml(label),
    "<key>ProgramArguments</key><array>" + xml(node) + xml(entry) + "</array>",
    "<key>WorkingDirectory</key>" + xml(dirname(dirname(node))),
    "<key>RunAtLoad</key><true/>",
    stateHome ? "<key>EnvironmentVariables</key><dict><key>XDG_STATE_HOME</key>" + xml(stateHome) + "</dict>" : "",
    "</dict></plist>", "",
  ].join("\n"));
}

export async function windowsStart(enabled: boolean, options: {
  desktop?: string; reg(...args: string[]): Promise<unknown>;
}) {
  const { desktop, reg } = options;
  const value = ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", label];
  if (!enabled) {
    try { await reg("QUERY", ...value); }
    catch (error) {
      if ((error as { code?: number }).code === 1) return;
      throw error;
    }
    await reg("DELETE", ...value, "/f");
    return;
  }
  const command = '"' + desktop + '" --start-daemon';
  if (!desktop || /["\r\n]/.test(desktop) || command.length > 260) throw new Error("Invalid Windows login startup path.");
  await reg("ADD", ...value, "/t", "REG_SZ", "/d", command, "/f");
}

export async function desktopStartup(enabled: boolean) {
  if (process.platform === "darwin") {
    return macStart(enabled, { home: homedir(), node: process.execPath,
      entry: fileURLToPath(new URL("../main.js", import.meta.url)), stateHome: process.env.XDG_STATE_HOME });
  }
  if (process.platform === "win32") {
    const registry = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    return windowsStart(enabled, { desktop: process.env.UNIMUX_DESKTOP_EXE,
      reg: (...args) => promisify(execFile)(registry, args, { windowsHide: true, timeout: 5000 }) });
  }
}
