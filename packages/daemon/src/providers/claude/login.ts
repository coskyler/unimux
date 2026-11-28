import { spawn } from "node:child_process";
import { once } from "node:events";
import { claudeExecutable } from "./executable.js";

try {
  const child = spawn(claudeExecutable(), ["auth", "login"], { stdio: "inherit" });
  const [code] = await once(child, "exit") as [number | null];
  process.exitCode = code ?? 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
