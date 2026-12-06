import { localFilePath } from "@unimux/daemon-protocol";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { fileTypeFromBuffer } from "file-type";
import { lookup } from "mime-types";

/** Inspect and stream the same open file, even if its path is replaced during a request. */
export async function openReferencedFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file");
    const header = Buffer.alloc(Math.min(stat.size, 4100));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    // A short or unrecognized header can still belong to a readable file.
    const type = await fileTypeFromBuffer(header.subarray(0, bytesRead)).catch(() => undefined);
    return { handle, size: stat.size, mimeType: type?.mime || lookup(path) || "application/octet-stream" };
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
