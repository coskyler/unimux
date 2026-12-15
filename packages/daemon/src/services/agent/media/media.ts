import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { create as disposition } from "content-disposition";
import { basename } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { openReferencedFile, resolveReferencedFile } from "./referenced-file.js";
import { previewMediaKind, rpcError, type Attachment } from "@unimux/daemon-protocol";
import { RpcError } from "../../../errors.js";
import type { SessionManager } from "../sessions/manager.js";

type MediaSource = { attachment: Attachment } | { path: string };

/** A signed URL grants reads of exactly one resource for this daemon instance. */
export class MediaAccess {
  private readonly key = randomBytes(32);
  constructor(private readonly manager: SessionManager) {}
  private signature(claim: string) { return createHmac("sha256", this.key).update(claim).digest("hex"); }

  url(base: string, source: MediaSource) {
    if ("attachment" in source && (!previewMediaKind(source.attachment.mimeType) || !source.attachment.size))
      throw new RpcError(rpcError.invalidParams, "This file does not have an inline media preview");
    const claim = Buffer.from(JSON.stringify(source)).toString("base64url");
    return base + "/media/" + claim + "." + this.signature(claim);
  }

  async referencedFileUrl(base: string, cwd: string, source: string) {
    const path = resolveReferencedFile(cwd, source);
    if (!path) throw new RpcError(rpcError.invalidParams, "Invalid local file path");
    const url = this.url(base, { path });
    const file = await openReferencedFile(path).catch(() => {
      throw new RpcError(rpcError.notFound, "File unavailable");
    });
    await file.handle.close();
    return { url, mimeType: file.mimeType };
  }

  private verify(url: string): MediaSource | undefined {
    const match = /^\/media\/([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(url);
    if (!match) return;
    const [, claim, signature] = match;
    if (!timingSafeEqual(Buffer.from(signature!, "hex"), Buffer.from(this.signature(claim!), "hex"))) return;
    return JSON.parse(Buffer.from(claim!, "base64url").toString("utf8")) as MediaSource;
  }

  async serve(request: IncomingMessage, response: ServerResponse) {
    const url = request.url ?? "";
    const download = url.endsWith("?download");
    const source = this.verify(download ? url.slice(0, -"?download".length) : url);
    if (!source || (request.method !== "GET" && request.method !== "HEAD")) { response.writeHead(404).end(); return; }
    let handle: FileHandle | undefined;
    try {
      let mimeType: string, size: number;
      if ("attachment" in source) {
        handle = await this.manager.openAttachment(source.attachment);
        ({ mimeType, size } = source.attachment);
      } else {
        ({ handle, size, mimeType } = await openReferencedFile(source.path));
      }
      const range = byteRange(request.headers.range, size);
      if (!range) { response.writeHead(416, { "Content-Range": "bytes */" + size }).end(); return; }
      response.writeHead(range.partial ? 206 : 200, {
        "Content-Type": mimeType,
        ...("path" in source && {
          // Module scripts and canvas images in an opaque widget can read this signed resource.
          "Access-Control-Allow-Origin": "null",
          "Content-Disposition": disposition(basename(source.path), {
            type: !download && (/^(image|video|audio)\//.test(mimeType) || mimeType === "application/pdf" || mimeType === "text/plain") ? "inline" : "attachment",
          }),
        }),
        "Content-Security-Policy": mimeType === "image/svg+xml"
          ? "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'"
          : "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
        ...("attachment" in source && download && { "Content-Disposition": disposition(basename(source.attachment.name)) }),
        "Content-Length": range.end - range.start + 1,
        "Accept-Ranges": "bytes",
        ...(range.partial && { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }),
        "Cache-Control": "attachment" in source ? "private, immutable" : "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (request.method === "HEAD" || size === 0) response.end();
      else await pipeline(handle.createReadStream({ start: range.start, end: range.end, autoClose: false }), response);
    } catch {
      if (!response.headersSent) response.writeHead(404, {"Content-Type":"text/plain", "Cache-Control":"no-store"}).end("File unavailable");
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
