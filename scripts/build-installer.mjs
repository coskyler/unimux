import { copyFile, chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const native = join(root, "packages/ui/src-tauri");
const output = join(native, "runtime");
await rm(output, { recursive: true, force: true });
execSync("pnpm build", { cwd: root, stdio: "inherit" });
// The Agent SDK ships optional Claude Code binaries. The host supplies the CLI.
execSync("pnpm --config.inject-workspace-packages=true --config.node-linker=hoisted --filter @unimux/daemon deploy --prod --no-optional packages/ui/src-tauri/runtime", { cwd: root, stdio: "inherit" });

const { name, type, imports } = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
const { identifier } = JSON.parse(await readFile(join(native, "tauri.official.conf.json"), "utf8"));
const manifest = { name, type, imports, unimuxProfile: identifier };
await writeFile(join(output, "package.json"), JSON.stringify(manifest, null, 2));
for (const name of ["pnpm-lock.yaml", "node_modules/.bin", "node_modules/.modules.yaml", "node_modules/.package-map.json", "node_modules/.pnpm"]) {
  await rm(join(output, name), { recursive: true, force: true });
}
const bin = join(output, "bin");
const windows = process.platform === "win32";
const notice = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
if (!notice.ok) throw new Error(`Could not obtain the Node.js license for ${process.version}`);
await writeFile(join(bin, "NODE-LICENSE.txt"), await notice.text());
await copyFile(process.execPath, join(bin, windows ? "node.exe" : "node"));
await writeFile(join(bin, "unimux.cmd"), '@echo off\r\n"%~dp0node.exe" "%~dp0..\\dist\\src\\cli\\main.js" %*\r\n');
await writeFile(join(bin, "unimux"), '#!/bin/sh\nbin=$(dirname "$0")\nexec "$bin/node" "$bin/../dist/src/cli/main.js" "$@"\n');
await chmod(join(bin, "unimux"), 0o755);

if (!windows && process.platform !== "darwin") throw new Error("Build the installer on macOS or Windows");
execSync(`pnpm --filter @unimux/ui tauri build --config src-tauri/tauri.official.conf.json --bundles ${windows ? "nsis" : "app,dmg"} -- --locked`, { cwd: root, stdio: "inherit" });
