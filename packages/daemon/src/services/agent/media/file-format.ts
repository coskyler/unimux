import type { FileHandle } from "node:fs/promises";
import { fileTypeFromBuffer } from "file-type";
import { extension, lookup } from "mime-types";
import { previewMediaKind } from "@unimux/daemon-protocol";

const binary = "application/octet-stream";

function canonicalMime(type: string) {
  if (type === "video/x-m4v") return "video/mp4";
  if (type === "image/apng") return "image/png";
  return type;
}

export function matchesMediaType(actual: string, declared: string) {
  // HEIC is a HEIF variant. Cameras may identify the container with either brand.
  const heif = (type: string) => /^image\/hei[cf](-sequence)?$/.test(type);
  return actual === canonicalMime(declared) || (heif(actual) && heif(declared));
}

export function mediaMimeForPath(path: string) {
  const type = lookup(path);
  return type && previewMediaKind(type) ? canonicalMime(type) : undefined;
}

export function mediaExtension(type: string) {
  return previewMediaKind(type) ? extension(type) || undefined : undefined;
}

// file-type detects binary files. Only recognize SVG at the XML document root.
function svgRoot(header: Buffer) {
  let text = header.toString("utf8").trimStart();
  while (true) {
    const end = text.startsWith("<?") ? "?>" : text.startsWith("<!--") ? "-->" :
      text.startsWith("<!DOCTYPE svg") ? ">" : undefined;
    if (!end) return /^<svg[\s/>]/.test(text);
    const index = text.indexOf(end);
    if (index < 0) return false;
    text = text.slice(index + end.length).trimStart();
  }
}

/** Inspect the same descriptor we publish or stream. Never grant a preview from a filename or upload hint alone. */
export async function detectFileMime(file: FileHandle, size: number, name: string, hint = "") {
  const header = Buffer.alloc(Math.min(size, 4100));
  const { bytesRead } = await file.read(header, 0, header.length, 0);
  const bytes = header.subarray(0, bytesRead);
  const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
  if ((!detected || detected.mime === "application/xml") && svgRoot(bytes)) return "image/svg+xml";
  // file-type needs the first TIFF directory, which can follow the entire pixel array.
  if (!detected && bytes.length >= 8 && size > bytes.length) {
    const signature = bytes.toString("latin1", 0, 4);
    const offset = signature === "II*\0" ? bytes.readUInt32LE(4) : signature === "MM\0*" ? bytes.readUInt32BE(4) : 0;
    if (offset >= 8 && offset + 2 <= size) return "image/tiff";
  }
  const guessed = lookup(name) || hint.toLowerCase();
  // MP4 containers can also carry audio-only recordings.
  if (detected && !(detected.mime === "video/mp4" && guessed.startsWith("audio/"))) return canonicalMime(detected.mime);
  if (previewMediaKind(guessed) || guessed === "application/pdf") return binary;
  return /^[a-z0-9!#$&^_.+\-]+\/[a-z0-9!#$&^_.+\-]+$/.test(guessed) && guessed.length <= 100 ? guessed : binary;
}
