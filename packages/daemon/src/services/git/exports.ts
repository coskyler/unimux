import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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

  open(path: string, blob: SourceBlob) {
    if (this.closed) throw new Error("Daemon is stopping");
    const root = this.root ??= mkdtemp(join(tmpdir(), "unimux-source-"));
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
