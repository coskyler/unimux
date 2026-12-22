import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { tags, writeNotices } from "./tailnet-notices.mjs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../packages/tailnet/", import.meta.url));
const bin = join(cwd, "../daemon/dist/bin");
const target = "./cmd/unimux-tailnet";
const env = { ...process.env, CGO_ENABLED: "0" };
for (const name of Object.keys(env)) if (/^TS(NET)?_/i.test(name)) delete env[name];

function go(...args) {
  return execFileSync("go", args, {
    cwd, env, stdio: "inherit",
  });
}

switch (process.argv[2]) {
  case "build": {
    await mkdir(bin, { recursive: true });
    const path = join(bin, process.platform === "win32" ? "unimux-tailnet.exe" : "unimux-tailnet");
    go("build", "-mod=readonly", "-tags", tags, "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", path, target);
    await writeNotices({ cwd, env, target, bin });
    break;
  }
  case "test":
    go("test", "-mod=readonly", "-tags", tags + ",unimux_integration", "-count=1", "-timeout=5m", "./...");
    break;
  default:
    throw new Error("Expected build or test.");
}
