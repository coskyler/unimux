import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(new URL("../packages/daemon/src/services/agent/providers/codex/generated/", import.meta.url));
const codex = process.env.UNIMUX_CODEX_PATH || "codex";
const temporary = mkdtempSync(join(tmpdir(), "unimux-codex-types-"));
const entries = [
  "InitializeParams",
  "v2/AgentMessageDeltaNotification",
  "v2/AutoReviewRequirements",
  "v2/CollaborationModeMask",
  "v2/ExperimentalFeature",
  "v2/Model",
  "v2/ModelListParams",
  "v2/ModelsRequirements",
  "v2/PermissionProfileSummary",
  "v2/ThreadStartParams",
  "v2/ThreadResumeParams",
  "v2/TurnStartParams",
  "v2/TurnInterruptParams",
];
const visited = new Set();

try {
  const version = execFileSync(codex, ["--version"], { encoding: "utf8" }).trim();
  execFileSync(codex, ["app-server", "generate-ts", "--out", temporary], { stdio: "inherit" });
  for (const entry of entries) copyType(resolve(temporary, entry + ".ts"));
  writeFileSync(join(output, "README.md"), `Generated from \`${version}\` using \`node scripts/generate-codex-types.mjs\`.\n`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

function copyType(filename) {
  if (visited.has(filename)) return;
  visited.add(filename);
  const name = relative(temporary, filename);
  if (name.startsWith("..")) throw new Error("Generated type escaped the schema directory");
  const contents = readFileSync(filename, "utf8").replaceAll("\r\n", "\n").replace(
    /from "(\.[^"]+)";/g,
    (_match, specifier) => {
      const module = specifier.replace(/\.js$/, "");
      copyType(resolve(dirname(filename), module + ".ts"));
      return `from "${module}.js";`;
    },
  );
  const target = join(output, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}
