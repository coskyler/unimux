import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { detectedMime } from "../sessions/file-format.js";
import { previewMediaMime, isPreviewMedia, rpcError, type Attachment } from "@unimux/agent-protocol";
import { RpcError } from "../errors.js";
import type { SessionManager } from "../sessions/manager.js";

type MediaSource = { attachment: Attachment } | { path: string };

/** A signed URL grants reads of exactly one resource for this daemon instance. */
export class MediaAccess {
  private readonly key = randomBytes(32);
  constructor(private readonly manager: SessionManager) {}
  private signature(claim: string) { return createHmac("sha256", this.key).update(claim).digest("hex"); }

  url(base: string, source: MediaSource) {
    if ("attachment" in source && (!isPreviewMedia(source.attachment.mimeType) || !source.attachment.size))
      throw new RpcError(rpcError.invalidParams, "This file does not have an inline media preview");
    const claim = Buffer.from(JSON.stringify(source)).toString("base64url");
    return base + "/media/" + claim + "." + this.signature(claim);
  }

  private verify(url: string): MediaSource | undefined {
    const match = /^\/media\/([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(url);
    if (!match) return;
    const [, claim, signature] = match;
    if (!timingSafeEqual(Buffer.from(signature!, "hex"), Buffer.from(this.signature(claim!), "hex"))) return;
    return JSON.parse(Buffer.from(claim!, "base64url").toString("utf8")) as MediaSource;
  }

  async serve(request: IncomingMessage, response: ServerResponse) {
    const source = this.verify(request.url ?? "");
    if (!source || (request.method !== "GET" && request.method !== "HEAD")) { response.writeHead(404).end(); return; }
    let handle: FileHandle | undefined;
    try {
      let mimeType: string, size: number;
      if ("attachment" in source) {
        handle = await this.manager.openAttachment(source.attachment);
        ({ mimeType, size } = source.attachment);
      } else {
        handle = await open(source.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
        const stat = await handle.stat();
        if (!stat.isFile() || !stat.size) throw new Error("Media unavailable");
        size = stat.size;
        const header = Buffer.alloc(Math.min(4096, size));
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const detected = detectedMime(header.subarray(0, bytesRead));
        if (!detected || detected !== previewMediaMime(source.path)) throw new Error("Unsupported media");
        mimeType = detected;
      }
      const range = byteRange(request.headers.range, size);
      if (!range) { response.writeHead(416, { "Content-Range": "bytes */" + size }).end(); return; }
      response.writeHead(range.partial ? 206 : 200, {
        "Content-Type": mimeType,
        "Content-Length": range.end - range.start + 1,
        "Accept-Ranges": "bytes",
        ...(range.partial && { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }),
        "Cache-Control": "attachment" in source ? "private, immutable" : "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (request.method === "HEAD") response.end();
      else await pipeline(handle.createReadStream({ start: range.start, end: range.end, autoClose: false }), response);
    } catch {
      if (!response.headersSent) response.writeHead(404, {"Content-Type":"text/plain", "Cache-Control":"no-store"}).end("Media file is unavailable");
      else response.destroy();
    } finally { await handle?.close().catch(() => {}); }
  }
}

export function byteRange(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !match[1] && !match[2]) return;
  const left = match[1] ? Number(match[1]) : undefined, right = match[2] ? Number(match[2]) : undefined;
  if (left !== undefined && !Number.isSafeInteger(left) || right !== undefined && !Number.isSafeInteger(right)) return;
  const start = left ?? Math.max(0, size - right!);
  const end = left === undefined ? size - 1 : Math.min(size - 1, right ?? size - 1);
  if (start >= size || start > end) return;
  return { start, end, partial: true };
}
