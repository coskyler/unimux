import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { desktopIconSvg } from "./desktop-icon.mjs";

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
const artwork = `data:image/png;base64,${readFileSync(new URL("source.png", icons)).toString("base64")}`;
const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const temp = realpathSync(tmpdir());
const output = mkdtempSync(join(temp, "unimux-icons-"));
const check = process.argv.includes("--check");
try {
  // The transparent margin keeps the tile at the optical size of other Dock icons.
  const source = join(output, "desktop.svg");
  writeFileSync(source, desktopIconSvg(artwork));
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
