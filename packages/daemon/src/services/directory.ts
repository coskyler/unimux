import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { rpcError, type DirectoryListing } from "@unimux/daemon-protocol";
import { errorMessage, RpcError } from "../errors.js";

async function isDirectory(path: string) {
  return stat(path).then(info => info.isDirectory(), () => false);
}

export async function listDirectory({ path = homedir() }: { path?: string | null }): Promise<DirectoryListing> {
  const directories: DirectoryListing["directories"] = [];
  if (path === null && process.platform === "win32") {
    const drives = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", letter => letter + ":\\");
    const available = await Promise.all(drives.map(isDirectory));
    return { path, directories: drives.filter((_, i) => available[i]).map(path => ({ name: path, path })) };
  }
  if (!path || !isAbsolute(path)) throw new RpcError(rpcError.invalidParams, "Choose an absolute directory path.");
  path = resolve(path);
  const parent = dirname(path);
  try {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && await isDirectory(child))) {
        directories.push({ name: entry.name, path: child });
      }
    }
  } catch (error) {
    throw new RpcError(rpcError.unavailable, errorMessage(error));
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  directories.sort((a, b) => collator.compare(a.name, b.name));
  return { path, parent: parent !== path ? parent : process.platform === "win32" ? null : undefined, directories };
}
