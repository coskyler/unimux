import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

function runnable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The SDK and execFile both need the native target of a Windows launcher.
function windowsLauncher(shim: string) {
  if (!runnable(shim)) return;
  const directory = dirname(shim);
  const npm = join(directory, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (runnable(npm)) return npm;
  const winget = join(directory, "..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe");
  if (runnable(winget)) return winget;
}

export function claudeExecutable(
  override = process.env.UNIMUX_CLAUDE_PATH, path = process.env.PATH ?? "", home = homedir(),
): string {
  const windows = process.platform === "win32";
  if (override) {
    if (!isAbsolute(override)) throw new Error("UNIMUX_CLAUDE_PATH must be an absolute path to the Claude Code executable");
    if (windows && basename(override).toLowerCase() === "claude.cmd") {
      const target = windowsLauncher(override);
      if (!target) throw new Error("Point UNIMUX_CLAUDE_PATH at the native claude.exe executable.");
      return target;
    }
    if (!runnable(override)) throw new Error("Check UNIMUX_CLAUDE_PATH. The configured Claude Code executable is unavailable.");
    return override;
  }

  // Resolve before changing into a project. Never search the workspace or invoke a shell.
  for (const entry of [...path.split(delimiter), join(home, ".local", "bin")]) {
    const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    if (!isAbsolute(directory)) continue;
    const file = join(directory, windows ? "claude.exe" : "claude");
    if (runnable(file)) return file;
    if (windows) {
      const target = windowsLauncher(join(directory, "claude.cmd"));
      if (target) return target;
    }
  }
  throw new Error("Install Claude Code or point UNIMUX_CLAUDE_PATH at its executable");
}
