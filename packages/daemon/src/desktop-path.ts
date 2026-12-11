import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { delimiter } from "node:path";
import { promisify } from "node:util";

// Finder starts the bundled daemon outside the user's shell. Import only PATH.
export async function desktopPath(inherited: string, shell = process.env.SHELL || userInfo().shell || "/bin/zsh") {
  try {
    const { stdout } = await promisify(execFile)(shell, ["-ilc",
      "printf '\\0'; /usr/bin/printenv PATH; printf '\\0'"], { timeout: 2000, killSignal: "SIGKILL" });
    const login = stdout.split("\0")[1]?.trimEnd();
    if (login) return [...new Set([...login.split(delimiter), ...inherited.split(delimiter)].filter(Boolean))].join(delimiter);
  } catch { /* Keep the inherited search path if shell startup fails. */ }
  return inherited;
}
