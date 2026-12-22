import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../packages/tailnet/", import.meta.url));
const bin = join(cwd, "../daemon/dist/bin");
const target = "./cmd/unimux-tailnet";
const tags = "ts_omit_logtail,ts_omit_webclient,ts_omit_peerapiserver,ts_omit_taildrop,ts_omit_serve";
const env = { ...process.env, CGO_ENABLED: "0" };
for (const name of Object.keys(env)) if (/^TS(NET)?_/i.test(name)) delete env[name];

function go(...args) {
  const query = args[0] === "list" || args[0] === "env";
  return execFileSync("go", args, {
    cwd, env, encoding: "utf8", stdio: query ? ["ignore", "pipe", "inherit"] : "inherit",
  });
}

async function notices() {
  const entries = go("list", "-mod=readonly", "-tags", tags, "-deps", "-f",
    "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}}|{{.Dir}}{{end}}{{end}}", target);
  const modules = new Set(entries.trim().split(/\r?\n/).filter(Boolean));
  modules.add("Go|" + go("env", "GOROOT").trim());
  const notices = [];
  for (const row of [...modules].sort()) {
    const [name, root] = row.split("|");
    const files = (await readdir(root)).filter(file => /^(license|licence|notice|patents|copying)(\..*)?$/i.test(file)).sort();
    if (!files.some(file => /^licen[cs]e|copying/i.test(file))) throw new Error("Missing license for " + name);
    for (const file of files) notices.push(name + " — " + file + "\n\n" + (await readFile(join(root, file), "utf8")).trim());
  }
  await writeFile(join(bin, "TAILNET-LICENSES.txt"), notices.join("\n\n") + "\n");
}

switch (process.argv[2]) {
  case "build": {
    await mkdir(bin, { recursive: true });
    const path = join(bin, process.platform === "win32" ? "unimux-tailnet.exe" : "unimux-tailnet");
    go("build", "-mod=readonly", "-tags", tags, "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", path, target);
    await notices();
    break;
  }
  case "test":
    go("test", "-mod=readonly", "-tags", tags + ",unimux_integration", "-count=1", "-timeout=5m", "./...");
    break;
  default:
    throw new Error("Expected build or test.");
}
