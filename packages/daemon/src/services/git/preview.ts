import type { Readable } from "node:stream";
import { fileTypeFromBuffer } from "file-type";
import { lookup } from "mime-types";
import type { SourceFile } from "@unimux/daemon-protocol";

export type SourceBlob = { size: number; stream(): Readable };

export function binaryFormat(path: string) {
  const mime = lookup(path) || "";
  return mime.startsWith("image/") || mime.startsWith("audio/") ||
    /^(application\/(pdf|zip|msword|vnd\.(openxmlformats|ms-|oasis))|video\/(mp4|webm|quicktime))/.test(mime);
}

export async function preview(path: string, blob: SourceBlob): Promise<SourceFile> {
  const stream = blob.stream();
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    const reader = stream[Symbol.asyncIterator]();
    while (length < 8192) {
      const part = await reader.next();
      if (part.done) break;
      chunks.push(part.value);
      length += part.value.length;
    }
    const head = Buffer.concat(chunks, length).subarray(0, 8192);
    const detected = await fileTypeFromBuffer(head).catch(() => undefined);
    const mime = detected?.mime || lookup(path) || "application/octet-stream";
    const binary = { kind: "binary" as const, mime, size: blob.size };
    const utf16 = head[0] === 255 && head[1] === 254 ? "utf-16le" : head[0] === 254 && head[1] === 255 ? "utf-16be" : undefined;
    const image = mime.startsWith("image/");
    if (!image && !utf16 && (detected || binaryFormat(path) || head.includes(0))) return binary;
    for (let part = await reader.next(); !part.done; part = await reader.next()) chunks.push(part.value);
    const bytes = Buffer.concat(chunks);
    if (image) return { kind: "image", mime, size: bytes.length, data: bytes.toString("base64") };
    try {
      const text = new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
      let lines = text && !text.endsWith("\n") ? 1 : 0;
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
      return { kind: "text", text, lines };
    } catch { return binary; }
  } finally { stream.destroy(); }
}
