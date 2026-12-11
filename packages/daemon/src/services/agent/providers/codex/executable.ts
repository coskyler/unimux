import { existsSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

function npmEntry(directory: string) {
  return join(directory, "node_modules", "@openai", "codex", "bin", "codex.js");
}

// Use the npm entry with our own Node runtime so Windows never needs a command shell.
export function codexLaunch(command: string, args: readonly string[]) {
  if (process.platform !== "win32") return { command, args };
  const npm = (entry: string) => ({ command: process.execPath, args: [entry, ...args] });
  if (command !== "codex") {
    if (isAbsolute(command) && /\.cmd$/i.test(command)) {
      const entry = npmEntry(dirname(command));
      if (existsSync(entry) && /[\\/]codex\.cmd$/i.test(command)) return npm(entry);
    }
    return { command, args };
  }
  for (const dir of (process.env.PATH ?? "").split(";")) {
    const directory = dir.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(directory)) continue;
    const exe = join(directory, "codex.exe");
    if (existsSync(exe)) return { command: exe, args };
    const entry = npmEntry(directory);
    if (existsSync(entry) && existsSync(join(directory, "codex.cmd"))) return npm(entry);
  }
  if (process.env.LOCALAPPDATA) {
    const packages = join(process.env.LOCALAPPDATA, "Packages");
    try {
      for (const name of readdirSync(packages).sort()) {
        if (!name.startsWith("OpenAI.Codex_")) continue;
        const exe = join(packages, name, "LocalCache", "Local", "OpenAI", "Codex", "bin", "codex.exe");
        if (existsSync(exe)) return { command: exe, args };
      }
    } catch { /* The Store package directory is optional. */ }
  }
  return { command, args };
}
