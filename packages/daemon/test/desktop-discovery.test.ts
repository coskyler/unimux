import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { desktopPath } from "../src/desktop-path.js";
import { codexLaunch } from "../src/services/agent/providers/codex/executable.js";

test("desktop launch merges login PATH through shell startup output", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-shell-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shell = join(root, "shell");
  await writeFile(shell, '#!/bin/sh\necho "shell startup"\nexport PATH=/opt/tools:/usr/bin\nexec /bin/sh -c "$2"\n');
  await chmod(shell, 0o755);
  assert.equal(await desktopPath("/usr/bin:/bin", shell), "/opt/tools:/usr/bin:/bin");
  assert.equal(await desktopPath("/bin", join(root, "missing")), "/bin");
});

test("Windows Codex uses the same install for version probes and provider commands", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux Codex "));
  const bin = join(root, "npm");
  const entry = join(bin, "node_modules", "@openai", "codex", "bin", "codex.js");
  t.after(() => rm(root, { recursive: true, force: true }));
  const savedPath = process.env.PATH, savedLocal = process.env.LOCALAPPDATA;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    if (savedLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = savedLocal;
  });
  process.env.PATH = bin;
  process.env.LOCALAPPDATA = root;
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "console.log(process.argv[2])");
  await writeFile(join(bin, "codex.cmd"), "");
  for (const verb of ["--version", "app-server"]) {
    const { command, args } = codexLaunch("codex", [verb]);
    assert.equal(execFileSync(command, args, { encoding: "utf8" }).trim(), verb);
  }
  const native = join(bin, "codex.exe");
  await writeFile(native, "");
  assert.equal(codexLaunch("codex", []).command, native);
  process.env.PATH = "";
  const store = join(root, "Packages", "OpenAI.Codex_fixture", "LocalCache", "Local", "OpenAI", "Codex", "bin", "codex.exe");
  await mkdir(dirname(store), { recursive: true });
  await writeFile(store, "");
  assert.equal(codexLaunch("codex", []).command, store);
  assert.equal(codexLaunch(native, []).command, native);
});
