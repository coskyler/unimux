import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, sep } from "node:path";
import type { SourceRepository } from "./repository.js";

function observe(path: string, recursive: boolean, changed: (name: string | null) => void) {
  let watcher: FSWatcher | undefined;
  let fallback: NodeJS.Timeout | undefined;
  const poll = () => { fallback ??= setInterval(() => changed(null), 2000).unref(); };
  try {
    watcher = watch(path, { recursive }, (_, name) => changed(name));
    watcher.on("error", poll);
  } catch { poll(); }
  return () => { watcher?.close(); clearInterval(fallback); };
}

export async function watchSource(repo: SourceRepository, changed: () => void) {
  const stop: (() => void)[] = [];
  let timer: NodeJS.Timeout | undefined;
  const notify = () => {
    timer ??= setTimeout(() => { timer = undefined; changed(); }, 120);
  };
  const { target } = repo;
  const sides = target.diff ? [target.diff.from, target.diff.to] : [target.ref ? { ref: target.ref } : "workingTree"];
  if (target.diff && (sides.includes("index") || sides.includes("workingTree"))) {
    const index = await repo.indexPath();
    stop.push(observe(dirname(index), false, name => {
      if (!name || name === basename(index) || name === "HEAD") notify();
    }));
  }
  if (sides.includes("workingTree")) {
    const watchTree = () => observe(target.cwd, true, name => {
      if (!name || !name.split(sep).includes(".git")) notify();
    });
    let stopTree = watchTree();
    stop.push(() => stopTree());
    // A checkout can replace the directory being watched, invalidating its original inode.
    const parent = dirname(target.cwd);
    if (parent !== target.cwd) stop.push(observe(parent, false, name => {
      if (!name || name === basename(target.cwd)) {
        stopTree();
        stopTree = watchTree();
        notify();
      }
    }));
  }
  return () => { clearTimeout(timer); for (const release of stop) release(); };
}
