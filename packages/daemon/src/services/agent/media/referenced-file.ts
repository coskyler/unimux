import { localFilePath } from "@unimux/daemon-protocol";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { detectFileMime } from "./file-format.js";

/** Inspect and stream the same open file, even if its path is replaced during a request. */
export async function openReferencedFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file");
    return { handle, size: stat.size, mimeType: await detectFileMime(handle, stat.size, path) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export function resolveReferencedFile(cwd: string, source: string) {
  const reference = localFilePath(source);
  if (!reference) return;
  const path = /^~[\\/]/.test(reference)
    ? resolve(homedir(), reference.slice(2))
    : resolve(cwd, reference);
  if (process.platform === "win32" && (path.startsWith("\\\\") ||
    path.slice(2).split("\\").some(part => part.includes(":") || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)))) return;
  return path;
}
