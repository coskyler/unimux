import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tailnet = fileURLToPath(new URL("../packages/tailnet", import.meta.url));
export const tags = (await readFile(join(tailnet, "build.tags"), "utf8")).trim();

export async function writeNotices({ cwd, env, target, bin }) {
  const go = (...args) => execFileSync("go", args, { cwd, env, encoding: "utf8" });
  const entries = go("list", "-mod=readonly", "-tags", tags, "-deps", "-f",
    "{{with .Module}}{{if not .Main}}{{.Path}}@{{.Version}}|{{.Dir}}{{end}}{{end}}", target);
  const modules = new Set(entries.trim().split(/\r?\n/).filter(Boolean));
  modules.add("Go|" + go("env", "GOROOT").trim());
  const notices = [];
  for (const row of [...modules].sort()) {
    const [name, root] = row.split("|");
    if (root === tailnet) continue; // The mobile module imports our own node.
    const files = (await readdir(root)).filter(file => /^(license|licence|notice|patents|copying)(\..*)?$/i.test(file)).sort();
    if (!files.some(file => /^licen[cs]e|copying/i.test(file))) throw new Error("Missing license for " + name);
    for (const file of files) notices.push(name + " — " + file + "\n\n" + (await readFile(join(root, file), "utf8")).trim());
  }
  await writeFile(join(bin, "TAILNET-LICENSES.txt"), notices.join("\n\n") + "\n");
}
