import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { claudeExecutable } from "../src/services/agent/providers/claude/executable.js";

async function executable(file: string) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "", { mode: 0o755 });
  return file;
}

test("Claude uses the host PATH, then the native install, and never falls back from an explicit override", async t => {
  const home = await mkdtemp(join(tmpdir(), "claude host "));
  t.after(() => rm(home, { recursive: true, force: true }));
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const bin = join(home, "tools");
  const path = ["", ".", "relative", bin].join(delimiter);
  assert.throws(() => claudeExecutable("", path, home), /Install Claude Code/);
  const local = await executable(join(home, ".local", "bin", name));
  assert.equal(claudeExecutable("", path, home), local);
  const preferred = await executable(join(bin, name));
  assert.equal(claudeExecutable("", path, home), preferred);
  assert.equal(claudeExecutable(local, path, home), local);
  assert.throws(() => claudeExecutable(name, path, home), /absolute path/);
  const missing = join(home, "missing");
  assert.throws(() => claudeExecutable(missing, path, home), /UNIMUX_CLAUDE_PATH/);
  const provider = claudeProvider({ executable: missing });
  assert.equal((await provider.probe()).available, false);
  await assert.rejects(provider.details!(), /UNIMUX_CLAUDE_PATH/);
});

test("Windows Claude resolves npm and WinGet launchers to native executables", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "claude launchers "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "Links");
  const shim = await executable(join(bin, "claude.cmd"));
  const winget = await executable(join(root, "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"));
  assert.equal(claudeExecutable("", bin, root), winget);
  const npm = await executable(join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
  assert.equal(claudeExecutable("", `"${bin}"`, root), npm);
  assert.equal(claudeExecutable(shim, "", root), npm);
});
