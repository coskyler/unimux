import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { generate, parse, walk } from "css-tree";

const tokens = new Map();
const stylesheet = readFileSync(new URL("../src/design/tokens.css", import.meta.url), "utf8");
walk(parse(stylesheet, { parseCustomProperty: true }), {
  visit: "Declaration",
  enter({ property, value }) {
    if (property.startsWith("--")) tokens.set(property, generate(value));
  },
});

function resolveTokens(source, path = []) {
  return source.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_, name) => {
    if (!tokens.has(name) || path.includes(name)) throw new Error(`Invalid icon token ${name}`);
    return resolveTokens(tokens.get(name), [...path, name]);
  });
}

function normalizeIcon(name, bytes) {
  if (name !== "icon.icns") return bytes;
  if (bytes.toString("ascii", 0, 4) !== "icns" || bytes.readUInt32BE(4) !== bytes.length) {
    throw new Error("Invalid ICNS icon header");
  }
  // The Tauri CLI can emit identical ICNS records in different orders.
  const entries = [];
  for (let offset = 8; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset + 4);
    if (size < 8 || size > bytes.length - offset) throw new Error("Invalid ICNS icon record");
    entries.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return Buffer.concat([bytes.subarray(0, 8), ...entries.sort(Buffer.compare)]);
}

const icons = new URL("../src-tauri/icons/", import.meta.url);
const svg = resolveTokens(readFileSync(new URL("source.svg", icons), "utf8"));
if (svg.includes("var(")) throw new Error("The icon source has an unresolved color token");

const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const temp = realpathSync(tmpdir());
const output = mkdtempSync(join(temp, "unimux-icons-"));
const check = process.argv.includes("--check");
try {
  const source = join(output, "source.svg");
  writeFileSync(source, svg);
  execFileSync(process.execPath, [cli, "icon", source, "--output", output], { stdio: check ? "pipe" : "inherit" });
  for (const name of ["icon.png", "icon.ico", "icon.icns"]) {
    const generated = normalizeIcon(name, readFileSync(join(output, name)));
    const destination = new URL(name, icons);
    if (existsSync(destination) && generated.equals(normalizeIcon(name, readFileSync(destination)))) continue;
    if (check) throw new Error(`${name} is out of date. Run pnpm --filter @unimux/ui icons:generate.`);
    writeFileSync(destination, generated);
  }
} finally {
  if (dirname(realpathSync(output)) === temp) rmSync(output, { recursive: true, force: true });
}
