import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import type { SourceEndpoint } from "@unimux/daemon-protocol";
import { SourceRepository } from "../src/services/git/repository.js";
import { SourceExports } from "../src/services/git/exports.js";
import { preview } from "../src/services/git/preview.js";

test("scoped source comparisons preserve the real index and work in either direction", async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "code");
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" }).toString().trim();
  git("init", "-q");
  const name = "lines [sample].txt";
  const path = join(cwd, name);
  await writeFile(path, "one\n");
  await writeFile(join(root, "outside"), "elsewhere\n");
  git("add", ".");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "first");
  const old = await SourceRepository.open({ cwd, ref: "HEAD" });
  assert.equal(old.target.ref, git("rev-parse", "HEAD"));
  await writeFile(path, "one\ntwo\n");
  git("add", ".");
  await writeFile(path, "one\ntwo\nthree\n");
  await writeFile(join(cwd, "new.txt"), "new");
  await writeFile(join(root, "outside"), "different\n");
  const savedIndex = await readFile(join(root, ".git", "index"));
  const source = (from: SourceEndpoint, to: SourceEndpoint) => SourceRepository.open({ cwd, diff: { from, to } });
  const head = { ref: "HEAD" };
  const local = await source(head, "workingTree");
  assert.deepEqual((await local.changes()).map(c => [c.path, c.added, c.deleted]), [[name, 2, 0], ["new.txt", 1, 0]]);
  assert.match((await local.diff(["--patch"], name)).toString(), /\+three/);
  assert.deepEqual((await (await source("workingTree", head)).changes()).map(c => [c.path, c.status, c.deleted]),
    [[name, "modified", 2], ["new.txt", "deleted", 1]]);
  assert.equal((await (await source(head, "index")).changes())[0]?.added, 1);
  assert.equal((await (await source("index", head)).changes())[0]?.deleted, 1);
  assert.equal((await (await source("index", "workingTree")).changes())[0]?.added, 1);
  assert.equal((await (await source("workingTree", "index")).changes())[0]?.deleted, 1);
  assert.equal((await (await source("emptyTree", head)).changes())[0]?.status, "added");
  assert.deepEqual(await (await source(head, head)).changes(), []);
  assert.equal((await buffer((await local.blob(name, "index")).stream())).toString(), "one\ntwo\n");
  assert.deepEqual(await readFile(join(root, ".git", "index")), savedIndex);
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "second");
  const committed = await source({ ref: old.target.ref! }, head);
  assert.equal((await committed.changes())[0]?.added, 1);
  await rm(cwd, { recursive: true });
  const restored = await SourceRepository.open(old.target);
  assert.deepEqual(await restored.directory(), [{ path: name, directory: false }]);
  assert.deepEqual(await preview(name, await restored.blob(name)), { kind: "text", text: "one\n", lines: 1 });
});

test("a pinned folder can reopen after a file replaces it or its parent", async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "lib");
  const cwd = join(parent, "code");
  const sibling = join(root, "sibling");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(sibling, "code"), { recursive: true });
  await writeFile(join(sibling, "code", "other"), "other");
  await writeFile(join(cwd, "original"), "old");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "first");
  const { target } = await SourceRepository.open({ cwd, ref: "HEAD" });
  const comparison = await SourceRepository.open({ cwd, diff: { from: { ref: "HEAD" }, to: "workingTree" } });
  for (const replaced of [cwd, parent]) {
    await rm(replaced, { recursive: true });
    await writeFile(replaced, "new");
    const restored = await SourceRepository.open(target);
    assert.deepEqual(await restored.directory(), [{ path: "original", directory: false }]);
    const diff = await SourceRepository.open(comparison.target);
    assert.deepEqual((await diff.changes()).map(c => [c.path, c.status, c.deleted]), [["original", "deleted", 1]]);
  }
  await rm(parent);
  await symlink(sibling, parent, "junction");
  assert.deepEqual(await (await SourceRepository.open(target)).directory(), [{ path: "original", directory: false }]);
  await rm(parent, { recursive: true });
  await symlink(root, parent, "junction");
  assert.deepEqual(await (await SourceRepository.open(target)).directory(), [{ path: "original", directory: false }]);
  const diff = await SourceRepository.open(comparison.target);
  assert.deepEqual((await diff.changes()).map(c => c.path), ["original"]);
});

test("untracked comparisons work when the repository path contains the path-list delimiter", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "unimux" + delimiter + "diff-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args]);
  git("init", "-q");
  await writeFile(join(cwd, "tracked"), "old");
  git("add", ".");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "first");
  await writeFile(join(cwd, "untracked"), "new");
  for (const from of [{ ref: "HEAD" }, "index"] as const) {
    const source = await SourceRepository.open({ cwd, diff: { from, to: "workingTree" } });
    assert.deepEqual((await source.changes()).map(c => c.path), ["untracked"]);
  }
});

test("plain folders browse outside Git and preserve PDF and image bytes", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "unimux-files-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const repo = await SourceRepository.open({ cwd });
  await mkdir(join(cwd, "docs"));
  const pdf = Buffer.from("%PDF-1.4\nexample");
  await writeFile(join(cwd, "docs", "paper.pdf"), pdf);
  assert.deepEqual(await repo.directory(), [{ path: "docs", directory: true }]);
  const blob = await repo.blob("docs/paper.pdf");
  assert.deepEqual(await preview("docs/paper.pdf", blob), { kind: "binary", mime: "application/pdf", size: pdf.length });
  assert.deepEqual(await buffer(blob.stream()), pdf);
  await writeFile(join(cwd, "diagram.svg"), "<svg/>");
  const image = await preview("diagram.svg", await repo.blob("diagram.svg"));
  assert.equal(image.kind, "image");
  if (image.kind === "image") assert.equal(Buffer.from(image.data, "base64").toString(), "<svg/>");
});

test("external opens can retry after the temp directory becomes available", async t => {
  const dir = await mkdtemp(join(tmpdir(), "unimux-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "report.pdf");
  await writeFile(file, "report");
  const blob = await (await SourceRepository.open({ cwd: dir })).blob("report.pdf");
  const opened: string[] = [];
  const exports = new SourceExports(async path => { opened.push(path); });
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const original = process.env[key];
  try {
    const unavailable = join(dir, "unavailable");
    process.env[key] = unavailable;
    await assert.rejects(exports.open("report.pdf", blob));
    await mkdir(unavailable);
    await exports.open("report.pdf", blob);
    assert.equal(await readFile(opened[0]!, "utf8"), "report");
  } finally {
    if (original == null) delete process.env[key];
    else process.env[key] = original;
    await exports.close();
  }
});

test("renamed binaries preserve exact before and after files for external applications", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "unimux-rename-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  const bytes = Buffer.from("%PDF-1.4\n" + "chapter\n".repeat(100));
  await writeFile(join(cwd, "original.pdf"), bytes);
  git("add", ".");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-qm", "book");
  git("mv", "original.pdf", "edition.pdf");
  const revised = Buffer.concat([bytes, Buffer.from("appendix\n")]);
  await writeFile(join(cwd, "edition.pdf"), revised);
  const repo = await SourceRepository.open({ cwd, diff: { from: { ref: "HEAD" }, to: "workingTree" } });
  const [change] = await repo.changes();
  assert.deepEqual(change, { path: "edition.pdf", previousPath: "original.pdf", status: "renamed", binary: true, added: 0, deleted: 0 });
  const opened: string[] = [];
  const exports = new SourceExports(async path => { opened.push(path); });
  t.after(() => exports.close());
  await exports.open(change.previousPath!, await repo.blob(change.previousPath!, repo.target.diff!.from));
  await exports.open(change.path, await repo.blob(change.path, repo.target.diff!.to));
  assert.deepEqual(await readFile(opened[0]!), bytes);
  assert.deepEqual(await readFile(opened[1]!), revised);
});
