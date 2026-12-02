import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { rpcError, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, type Attachment } from "@unimux/agent-protocol";
import { RpcError } from "../errors.js";

import type { ResolvedAttachment } from "../providers/types.js";

const EXTENSIONS: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
};
const SUFFIXES = Object.fromEntries(Object.entries(EXTENSIONS).map(([ext, mime]) => [mime, ext]));


function mimeOf(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6))) return "image/gif";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (data.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
}

/** Immutable content-addressed files, shared by drafts, queued messages and provider adapters. */
export class AttachmentStore {
  constructor(private readonly directory: string) {}

  async stage(source: string): Promise<Attachment> {
    if (!isAbsolute(source)) throw new RpcError(rpcError.invalidParams, "Choose a local attachment");
    if (!(await stat(source)).isFile()) throw new RpcError(rpcError.invalidParams, "Choose a regular file");
    const file = await open(source, "r");
    let data: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0 || info.size > MAX_ATTACHMENT_BYTES) {
        throw new RpcError(rpcError.invalidParams, "Attachments must be files no larger than 20 MiB");
      }
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size) throw new RpcError(rpcError.invalidParams, "Attachment changed while being read; select it again");
      data = buffer.subarray(0, offset);
    } finally { await file.close(); }
    const mimeType = mimeOf(data);
    if (!mimeType || EXTENSIONS[extname(source).toLowerCase()] !== mimeType || data.length > MAX_ATTACHMENT_BYTES) {
      throw new RpcError(rpcError.invalidParams, "Unsupported attachment format");
    }
    return this.save(data,mimeType,basename(source));
  }

  async image(source: {path:string}|{data:string;mimeType:string}, name?:string): Promise<Attachment> {
    if ("path" in source) {
      if (!EXTENSIONS[extname(source.path).toLowerCase()]?.startsWith("image/")) throw new RpcError(rpcError.invalidParams,"Unsupported image format");
      return this.stage(source.path);
    }
    if (source.data.length > Math.ceil(MAX_ATTACHMENT_BYTES/3)*4) throw new RpcError(rpcError.invalidParams,"Image too large");
    const data = Buffer.from(source.data,"base64");
    const mime = mimeOf(data);
    if (!mime?.startsWith("image/") || mime !== source.mimeType || !data.length || data.length > MAX_ATTACHMENT_BYTES) throw new RpcError(rpcError.invalidParams,"Invalid image content");
    return this.save(data,mime,name ?? "Image"+SUFFIXES[mime]);
  }

  private async save(data:Buffer,mimeType:string,name:string): Promise<Attachment> {
    const id = createHash("sha256").update(data).digest("hex");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, id + SUFFIXES[mimeType]);
    const existing = await stat(path).catch(() => undefined);
    if (existing?.isFile() && existing.size === data.length) return { id, name: name.slice(0, 255), mimeType, size: data.length };
    const temporary = join(this.directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
    return { id, name: name.slice(0, 255), mimeType, size: data.length };
  }

  async read(attachment: Attachment, offset:number): Promise<{data:string}> {
    const [resolved] = await this.resolve([attachment]);
    if (!resolved || offset >= resolved.size) throw new RpcError(rpcError.invalidParams,"Invalid attachment offset");
    const file = await open(resolved.path,"r");
    try {
      const data = Buffer.alloc(Math.min(128*1024,resolved.size-offset));
      const {bytesRead} = await file.read(data,0,data.length,offset);
      if (!bytesRead) throw new RpcError(rpcError.notFound,"Attachment content is unavailable");
      return {data:data.subarray(0,bytesRead).toString("base64")};
    } finally { await file.close(); }
  }

  async resolve(attachments: readonly Attachment[] = []): Promise<ResolvedAttachment[]> {
    if (attachments.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_TOTAL_BYTES) throw new RpcError(rpcError.invalidParams, "Total attachment size exceeds 40 MiB");
    return Promise.all(attachments.map(async attachment => {
      if (!/^[a-f0-9]{64}$/.test(attachment.id) || !Object.hasOwn(SUFFIXES, attachment.mimeType)) {
        throw new RpcError(rpcError.invalidParams, "Invalid attachment reference");
      }
      const path = join(this.directory, attachment.id + SUFFIXES[attachment.mimeType]);
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile() || info.size !== attachment.size || info.size > MAX_ATTACHMENT_BYTES) {
        throw new RpcError(rpcError.notFound, "Attachment content is unavailable");
      }
      return { ...attachment, path };
    }));
  }
}
