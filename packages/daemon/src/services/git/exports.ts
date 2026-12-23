import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import open from "open";
import type { SourceBlob } from "./preview.js";

// External applications can outlive the tab that supplied the file.
export class SourceExports {
  private root?: Promise<string>;
  private pending = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly openDocument: (path: string) => Promise<unknown> = open) {}

  open(path: string, blob: Pick<SourceBlob, "stream">) {
    if (this.closed) throw new Error("Daemon is stopping");
    const root = this.root ??= mkdtemp(join(tmpdir(), "unimux-source-")).catch(error => {
      this.root = undefined;
      throw error;
    });
    const write = async () => {
      const directory = join(await root, randomUUID());
      await mkdir(directory);
      try {
        const destination = join(directory, basename(path));
        await pipeline(blob.stream(), createWriteStream(destination, { mode: 0o400, flags: "wx" }));
        await this.openDocument(destination);
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
    };
    const task = write();
    this.pending.add(task);
    return task.finally(() => this.pending.delete(task));
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.pending);
    if (this.root) await rm(await this.root, { recursive: true, force: true });
  }
}

// A ticket grants the requesting device one stream from a live Git handle.
// No temporary copy or external application is needed on the execution host.
export class SourceTransfers {
  private grants = new Map<string, { peerId: string; read(): Promise<SourceBlob>; timer: NodeJS.Timeout }>();

  issue(peerId: string, read: () => Promise<SourceBlob>) {
    const ticket = randomUUID();
    const timer = setTimeout(() => this.grants.delete(ticket), 60_000).unref();
    this.grants.set(ticket, { peerId, read, timer });
    return { ticket };
  }

  async serve(peerId: string, ticket: string, response: ServerResponse) {
    const grant = this.grants.get(ticket);
    if (!grant || grant.peerId !== peerId) { response.writeHead(404).end(); return; }
    this.grants.delete(ticket);
    clearTimeout(grant.timer);
    try {
      const blob = await grant.read();
      if (response.destroyed) return;
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      await pipeline(blob.stream(), response);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(404).end();
    }
  }

  close() {
    for (const grant of this.grants.values()) clearTimeout(grant.timer);
    this.grants.clear();
  }
}
