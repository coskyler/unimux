import { copyFile, lstat, mkdir, mkdtemp, readdir, readlink, realpath, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { binaryFormat, type SourceBlob } from "./preview.js";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SourceChange, SourceEndpoint, SourceTarget } from "@unimux/daemon-protocol";
import { git, gitLine, gitStream, records } from "./command.js";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Starting Git in a replacement symlink would silently redirect a pinned
// folder to a different tree. Keep the path below the checkout literal.
async function checkoutDirectory(cwd: string) {
  const absent = (error: NodeJS.ErrnoException) => {
    if (!missing(error) && error.code !== "ENOTDIR" && error.code !== "ELOOP") throw error;
  };
  let existing: string | undefined;
  let checkout: string | undefined;
  for (let dir = cwd; ; dir = dirname(dir)) {
    // A marker reached through a link is only a fallback. A tracked directory
    // may have been replaced by a link to the root or even another checkout.
    const entry = await lstat(dir).catch(absent);
    if (entry?.isSymbolicLink()) {
      existing = checkout ?? existing;
      checkout = undefined;
      if (!existing && (await stat(dir).catch(absent))?.isDirectory()) existing = dir;
    } else if (entry?.isDirectory()) {
      existing ??= dir;
      if (!checkout && await lstat(join(dir, ".git")).catch(absent)) checkout = dir;
    }
    if (dir === dirname(dir)) break;
  }
  if (checkout) return checkout;
  if (!existing) throw new Error("No accessible parent directory");
  return existing;
}

export class SourceRepository {
  private constructor(readonly target: SourceTarget, readonly root: string, readonly prefix: string) {}

  static async open(input: SourceTarget) {
    if (!isAbsolute(input.cwd)) throw new Error("Expected an absolute directory path");
    const cwd = resolve(input.cwd);
    if (!input.ref && !input.diff) {
      if (!(await lstat(await realpath(cwd))).isDirectory()) throw new Error("Expected a directory");
      return new SourceRepository({ cwd }, cwd, "");
    }
    const existing = await checkoutDirectory(cwd);
    const root = await gitLine(existing, ["rev-parse", "--show-toplevel"]);
    const prefix = (await gitLine(existing, ["rev-parse", "--show-prefix"])) + relative(existing, cwd).split(sep).join("/");
    const pin = (ref: string) => gitLine(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
    const endpoint = async (side: SourceEndpoint) => typeof side === "object" ? { ref: await pin(side.ref) } : side;
    const target: SourceTarget = input.diff ? { cwd, diff: {
      from: await endpoint(input.diff.from), to: await endpoint(input.diff.to),
    } } : { cwd, ref: await pin(input.ref!) };
    return new SourceRepository(target, root, prefix.replace(/\/$/, ""));
  }

  private gitPath(path: string) {
    if (process.platform === "win32" && /[\\:]/.test(path)) throw new Error("Invalid file path");
    return [this.prefix, path].filter(Boolean).join("/");
  }

  private async diskPath(path: string) {
    const full = join(this.target.cwd, path);
    this.gitPath(path);
    const parent = relative(await realpath(this.target.cwd), await realpath(dirname(full)));
    if (parent === ".." || parent.startsWith(".." + sep) || isAbsolute(parent)) throw new Error("File is outside the viewer directory");
    return full;
  }

  async directory(path = "") {
    if (this.target.diff) throw new Error("A comparison lists changed paths");
    if (!this.target.ref) {
      const folder = path ? await this.diskPath(path) : this.target.cwd;
      if (path && !(await lstat(folder)).isDirectory()) throw new Error("Expected a directory");
      return (await readdir(folder, { withFileTypes: true })).map(entry =>
        ({ path: [path, entry.name].filter(Boolean).join("/"), directory: entry.isDirectory() }));
    }
    const tree = this.target.ref + ":" + this.gitPath(path);
    return records(await git(this.root, ["ls-tree", "-z", tree])).map(record => {
      const at = record.indexOf("\t");
      return { path: [path, record.slice(at + 1)].filter(Boolean).join("/"), directory: record.slice(0, at).includes(" tree ") };
    });
  }

  async blob(path: string, side: SourceEndpoint = this.target.ref ? { ref: this.target.ref } : "workingTree"): Promise<SourceBlob> {
    if (side === "emptyTree") throw new Error("This side contains no file");
    const name = this.gitPath(path);
    if (side === "workingTree") {
      const full = await this.diskPath(path);
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) {
        const bytes = Buffer.from(await readlink(full));
        return { size: bytes.length, stream: () => Readable.from([bytes]) };
      }
      if (!stat.isFile()) throw new Error("Expected a regular file");
      return { size: stat.size, stream: () => createReadStream(full) };
    }
    const object = await gitLine(this.root, ["rev-parse", "--verify", "--end-of-options", (side === "index" ? ":0:" : side.ref + ":") + name]);
    const size = Number(await gitLine(this.root, ["cat-file", "-s", object]));
    return { size, stream: () => gitStream(this.root, ["cat-file", "blob", object]) };
  }

  async indexPath() {
    return gitLine(this.root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  }

  async changes(): Promise<SourceChange[]> {
    const data = records(await this.diff(["--raw", "--numstat", "-z"]));
    const changes = new Map<string, SourceChange>();
    let i = 0;
    while (i < data.length && data[i]!.startsWith(":")) {
      const code = data[i++]!.split(" ").at(-1)!;
      const previousPath = code.startsWith("R") ? data[i++]! : undefined;
      const path = data[i++]!;
      const status = previousPath ? "renamed" : code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      const conflicted = code === "U" || changes.get(path)?.status === "conflicted";
      changes.set(path, { path, previousPath, status: conflicted ? "conflicted" : status, added: 0, deleted: 0, binary: false });
    }
    for (; i < data.length; i++) {
      const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(data[i]!);
      if (!record) throw new Error("Unrecognized Git line statistics");
      // Git emits a separate NUL-delimited pair of names for a rename.
      let path = record[3]!;
      if (!path) { i += 2; path = data[i]!; }
      const file = changes.get(path);
      if (file) {
        file.binary = record[1] === "-" || binaryFormat(file.path);
        file.added = file.binary ? 0 : Number(record[1]);
        file.deleted = file.binary ? 0 : Number(record[2]);
      }
    }
    return [...changes.values()];
  }

  async diff(format: string[], file = "", previousPath?: string) {
    const comparison = this.target.diff;
    if (!comparison) throw new Error("Expected a comparison");
    const tree = async (side: SourceEndpoint) => typeof side === "object" ? side.ref
      : side === "emptyTree" ? gitLine(this.root, ["hash-object", "-t", "tree", "--stdin"]) : side;
    let [a, b] = await Promise.all([tree(comparison.from), tree(comparison.to)]);
    if (a === b) return Buffer.alloc(0);
    const reverse = a === "workingTree" || (a === "index" && b !== "workingTree");
    if (reverse) [a, b] = [b, a];
    const directory = this.prefix && this.prefix + "/";
    const paths = [file ? this.gitPath(file) : directory || "."];
    if (previousPath) paths.push(this.gitPath(previousPath));
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", "--no-color", "--ita-invisible-in-index",
      "--relative=" + directory, ...format, ...(reverse ? ["-R"] : []), ...(b === "index" ? ["--cached"] : []),
      ...(a === "index" ? [] : [a]), ...(b === "workingTree" || b === "index" ? [] : [b]), "--", ...paths];
    if (b !== "workingTree") return git(this.root, args);
    const others = await git(this.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths]);
    if (!others.length) return git(this.root, args);

    // Intent-to-add makes untracked paths participate in the same native diff without staging them.
    const temporary = await mkdtemp(join(tmpdir(), "unimux-diff-"));
    try {
      const index = join(temporary, "index");
      await copyFile(await this.indexPath(), index).catch(error => { if (!missing(error)) throw error; });
      const objects = join(temporary, "objects");
      await mkdir(objects);
      const alternate = await gitLine(this.root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
      const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate.includes(delimiter) ? JSON.stringify(alternate) : alternate };
      await git(this.root, ["-c", "core.splitIndex=false", "-c", "core.hooksPath=" + temporary, "add", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], env, others);
      return await git(this.root, args, env);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
}
