import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function managedFile(path: string, marker: string) {
  const previous = await readFile(path, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous !== undefined && !previous.startsWith(marker)) throw new Error("An unmanaged file already exists at " + path);
  return {
    exists: previous !== undefined,
    async save(body: string) {
      const next = marker + body;
      if (previous === next) return;
      await mkdir(dirname(path), { recursive: true });
      const options = { mode: 0o600, flag: "wx" };
      if (previous === undefined) return writeFile(path, next, options);
      const temporary = path + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, next, options);
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
