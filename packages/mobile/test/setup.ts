import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

export const testNode = resolve("build", process.platform === "win32" ? "network.test.exe" : "network.test");

export default function setup() {
  mkdirSync("build", { recursive: true });
  execFileSync("go", ["test", "-c", "-o", testNode, "."], { cwd: "network", stdio: "inherit" });
}
