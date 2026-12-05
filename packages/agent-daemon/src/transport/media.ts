import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { attachmentSchema, isPreviewMedia, rpcError, type Attachment } from "@unimux/agent-protocol";
import { RpcError } from "../errors.js";
import type { SessionManager } from "../sessions/manager.js";

/** The URL authorizes exactly one immutable managed attachment, never a path.
 * Access lasts for the current daemon instance, including subsequent video seeks. */
export class MediaAccess {
  private readonly key = randomBytes(32);
  constructor(private readonly manager: SessionManager) {}
  private signature(claim: string) { return createHmac("sha256", this.key).update(claim).digest("hex"); }

  url(base: string, file: Attachment) {
    if (!isPreviewMedia(file.mimeType) || !file.size) throw new RpcError(rpcError.invalidParams,"This file does not have an inline media preview");
    const claim = Buffer.from(JSON.stringify({id:file.id,mimeType:file.mimeType,size:file.size,name:file.name})).toString("base64url");
    return base + "/media/" + claim + "." + this.signature(claim);
  }

  private verify(url: string) {
    const match = /^\/media\/([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(url);
    if (!match) return;
    const [, claim, signature] = match;
    if (!timingSafeEqual(Buffer.from(signature!, "hex"), Buffer.from(this.signature(claim!), "hex"))) return;
    try {
      const parsed = attachmentSchema.safeParse(JSON.parse(Buffer.from(claim!, "base64url").toString("utf8")));
      return parsed.success && isPreviewMedia(parsed.data.mimeType) && parsed.data.size > 0 ? parsed.data : undefined;
    } catch { return; }
  }

  async serve(request: IncomingMessage, response: ServerResponse) {
    const file = this.verify(request.url ?? "");
    if (!file || (request.method !== "GET" && request.method !== "HEAD")) { response.writeHead(404).end(); return; }
    let handle: Awaited<ReturnType<SessionManager["openAttachment"]>> | undefined;
    try {
      handle = await this.manager.openAttachment(file);
      const range = byteRange(request.headers.range, file.size);
      if (!range) { response.writeHead(416, { "Content-Range": "bytes */" + file.size }).end(); return; }
      response.writeHead(range.partial ? 206 : 200, {
        "Content-Type": file.mimeType,
        "Content-Length": range.end - range.start + 1,
        "Accept-Ranges": "bytes",
        ...(range.partial && { "Content-Range": `bytes ${range.start}-${range.end}/${file.size}` }),
        "Cache-Control": "private, immutable",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (request.method === "HEAD") response.end();
      else await pipeline(handle.createReadStream({ start: range.start, end: range.end, autoClose: false }), response);
    } catch {
      if (!response.headersSent) response.writeHead(404).end();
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
