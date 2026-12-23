import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, lstat, readFile, writeFile, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { rpcError, type Attachment } from "@unimux/daemon-protocol";
import { RpcError } from "../../../errors.js";
import type { ResolvedAttachment, ToolFile } from "../providers/types.js";
import { detectFileMime, matchesMediaType, mediaExtension, mediaMimeForPath } from "../media/file-format.js";

function validateFilename(name: string) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    throw new RpcError(rpcError.invalidParams, "Invalid attachment filename");
  if (process.platform === "win32" && (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name) ||
    /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)))
    throw new RpcError(rpcError.invalidParams, "Invalid Windows attachment filename");
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

const CHUNK_BYTES = 128 * 1024;

export interface AttachmentUpload {
  readonly active: boolean;
  append(bytes: Buffer, offset: number): Promise<Attachment | null>;
  abort(): Promise<void>;
}

/** Immutable content-addressed files. All ingress paths share one streaming writer. */
export function conversationAttachment({draftKey: _, ...file}: Attachment): Attachment { return file; }

export class AttachmentStore {
  private draftSecret?: Promise<Buffer>;
  private publications = Promise.resolve();
  constructor(private readonly directory: string) {}

  stage(source: string): Promise<Attachment> { return this.stageFile(source); }

  stageMedia(source: string): Promise<Attachment> {
    const expected = mediaMimeForPath(source);
    if (!expected) throw new RpcError(rpcError.invalidParams, "Unsupported media format");
    return this.stageFile(source,expected);
  }

  private async stageFile(source: string, requiredMime?: string): Promise<Attachment> {
    if (!isAbsolute(source)) throw new RpcError(rpcError.invalidParams, "Choose a local attachment");
    const file = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new RpcError(rpcError.invalidParams, "Choose a regular file");
      const upload = await this.begin(basename(source), "", before.size, {requiredMime,validate: async () => {
        const after = await file.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
          throw new RpcError(rpcError.invalidParams, "Attachment changed while being read; select it again");
      }});
      try {
        if (before.size === 0) return (await upload.append(Buffer.alloc(0),0))!;
        let offset = 0;
        while (offset < before.size) {
          const bytes = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, before.size - offset));
          const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
          if (!bytesRead) throw new RpcError(rpcError.invalidParams, "Attachment changed while being read; select it again");
          const result = await upload.append(bytes.subarray(0, bytesRead), offset);
          offset += bytesRead;
          if (result) return result;
        }
        throw new Error("Incomplete attachment");
      } finally { await upload.abort(); }
    } finally { await file.close(); }
  }

  private secret() {
    return this.draftSecret ??= this.loadDraftKey().catch(error => {
      this.draftSecret = undefined;
      throw error;
    });
  }

  private async loadDraftKey() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, ".draft-key");
    let key = await readFile(path).catch(missing);
    if (!key) {
      key = randomBytes(32);
      try { await writeFile(path, key, { mode: 0o600, flag: "wx" }); return key; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        key = await readFile(path);
      }
    }
    if (key.length !== 32) throw new Error("Invalid draft key");
    return key;
  }

  private async draftSignature(file: Attachment) {
    const claim = JSON.stringify([file.id, file.name, file.mimeType, file.size]);
    return createHmac("sha256", await this.secret()).update(claim).digest("hex");
  }

  async draft(file: Attachment): Promise<Attachment> { return {...file,draftKey:await this.draftSignature(file)}; }

  async canPreviewDraft(file: Attachment) {
    return !!file.draftKey && /^[a-f0-9]{64}$/.test(file.draftKey) &&
      timingSafeEqual(Buffer.from(file.draftKey,"hex"),Buffer.from(await this.draftSignature(file),"hex"));
  }

  async media(source: {path:string}|{data:string;mimeType:string}, name?:string): Promise<Attachment> {
    if ("path" in source) {
      return this.stageMedia(source.path);
    }
    const extension = mediaExtension(source.mimeType);
    if (!extension) throw new RpcError(rpcError.invalidParams,"Unsupported media format");
    return this.decode(source, name ?? "Media." + extension, source.mimeType);
  }

  toolFile(file: ToolFile, number: number): Promise<Attachment> {
    const extension = mediaExtension(file.mimeType);
    const name = "Tool result " + number + (extension ? "." + extension : "");
    return this.decode(file, name, extension ? file.mimeType : undefined);
  }

  private async decode(source: ToolFile, name: string, requiredMime?: string): Promise<Attachment> {
    // Decode aligned groups rather than allocating the full decoded image/video.
    const length = source.data.length;
    if (!length || length % 4 !== 0) throw new RpcError(rpcError.invalidParams, "Invalid media content");
    const size = length / 4 * 3 - (source.data.endsWith("==") ? 2 : source.data.endsWith("=") ? 1 : 0);
    const writer = await this.begin(name, source.mimeType, size, {requiredMime});
    try {
      let offset = 0;
      for (let start = 0; start < length; start += CHUNK_BYTES) {
        const encoded = source.data.slice(start, start + CHUNK_BYTES);
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded) throw new RpcError(rpcError.invalidParams, "Invalid media content");
        const result = await writer.append(bytes, offset);
        offset += bytes.length;
        if (result) return result;
      }
      throw new Error("Incomplete media");
    } finally { await writer.abort(); }
  }

  async begin(name: string, mimeHint: string, size: number, options?: {requiredMime?:string; validate?:()=>Promise<void>}): Promise<AttachmentUpload> {
    if (!Number.isSafeInteger(size) || size < 0)
      throw new RpcError(rpcError.invalidParams, "Unsupported attachment format");
    validateFilename(name);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, randomUUID() + ".tmp");
    const file = await open(temporary, "wx+", 0o600);
    const hash = createHash("sha256");
    let position = 0, busy = false, aborted = false, closed = false;
    let writing: Promise<Attachment | null> | undefined;
    const close = async () => { if (!closed) { closed = true; await file.close(); } };
    const cleanup = async () => { await close(); await rm(temporary, { force: true }); };
    const append = async (bytes: Buffer, offset: number): Promise<Attachment | null> => {
      if (aborted || closed || busy || (!bytes.length && size !== 0) || offset !== position || position + bytes.length > size)
        throw new RpcError(rpcError.conflict, "Attachment upload is out of sequence");
      busy = true;
      writing = (async () => {
        let written = 0;
        while (written < bytes.length) {
          const result = await file.write(bytes, written, bytes.length - written, position + written);
          if (!result.bytesWritten) throw new Error("Attachment write failed");
          written += result.bytesWritten;
        }
        hash.update(bytes);
        position += bytes.length;
        if (position < size) return null;
        const mimeType = await detectFileMime(file, size, name, mimeHint);
        if (options?.requiredMime && !matchesMediaType(mimeType, options.requiredMime))
          throw new RpcError(rpcError.invalidParams, "Unsupported media format");
        await options?.validate?.();
        if (aborted) throw new RpcError(rpcError.conflict, "Attachment upload cancelled");
        await close();
        const digest = hash.digest("hex");
        // The daemon owns the data-directory lock. Serialize only final publication;
        // reads, uploads, and hashing stay concurrent.
        const publication = this.publications.then(() => this.publish(temporary, digest, name, size));
        this.publications = publication.then(() => {}, () => {});
        return { id: await publication, name, mimeType, size };
      })();
      try { return await writing; }
      catch (error) { aborted = true; await cleanup(); throw error; }
      finally { busy = false; }
    };
    return { get active() { return !aborted && !closed; }, append, abort: async () => { aborted = true; await writing?.catch(() => {}); await cleanup(); } };
  }

  private async folderId(digest: string): Promise<string> {
    const prefix = digest.slice(0, 8);
    // Keep ownership outside the folder so every valid filename is available.
    const marker = join(this.directory, prefix + ".sha256");
    const owner = await readFile(marker, "utf8").catch(missing);
    if (owner !== undefined) return owner === digest ? prefix : digest;
    // Reuse a full-length fallback even if the short folder has since disappeared.
    // An existing short folder without an owner cannot be safely claimed either.
    if (await lstat(join(this.directory, digest)).catch(missing) ||
        await lstat(join(this.directory, prefix)).catch(missing)) return digest;
    await writeFile(marker, digest, { flag: "wx", mode: 0o600 });
    return prefix;
  }

  private async publish(temporary: string, digest: string, name: string, size: number): Promise<string> {
    const id = await this.folderId(digest);
    const folder = join(this.directory, id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!(await lstat(folder)).isDirectory()) throw new Error("Invalid attachment directory");
    const path = join(folder, name);
    const existing = await lstat(path).catch(missing);
    if (existing) {
      if (!existing.isFile() || existing.size !== size) throw new Error("Invalid stored attachment");
      await rm(temporary);
    } else {
      await rename(temporary, path);
    }
    return id;
  }

  async open(attachment: Attachment): Promise<FileHandle> {
    const [resolved] = await this.resolve([attachment]);
    const file = await open(resolved!.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await file.stat().catch(() => undefined);
    if (!info?.isFile() || info.size !== attachment.size) {
      await file.close();
      throw new RpcError(rpcError.notFound,"Attachment content is unavailable");
    }
    return file;
  }

  async resolve(attachments: readonly Attachment[] = []): Promise<ResolvedAttachment[]> {
    // Sequential descriptor checks keep the working set bounded independently of count.
    const resolved: ResolvedAttachment[] = [];
    for (const attachment of attachments) {
      if (!/^(?:[a-f0-9]{8}|[a-f0-9]{64})$/.test(attachment.id)) throw new RpcError(rpcError.invalidParams, "Invalid attachment reference");
      validateFilename(attachment.name);
      const folder = join(this.directory, attachment.id);
      if (!(await lstat(folder).catch(missing))?.isDirectory()) throw new RpcError(rpcError.notFound, "Attachment directory is unavailable");
      const path = join(folder, attachment.name);
      const info = await lstat(path).catch(missing);
      if (!info?.isFile() || info.size !== attachment.size) throw new RpcError(rpcError.notFound, "Attachment content is unavailable");
      resolved.push({ ...attachment, path });
    }
    return resolved;
  }
}
