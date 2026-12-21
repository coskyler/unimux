import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

export function makeToken(): string {
  return randomBytes(32).toString("hex");
}

export function tokenMatches(expected: string, provided: string): boolean {
  const candidate = Buffer.from(provided);
  const token = Buffer.from(expected);
  return candidate.length === token.length && timingSafeEqual(candidate, token);
}

export interface Discovery {
  url: string;
  token: string;
  version: number;
  instanceId: string;
  pid: number;
}

export function writePrivateJson(path: string, data: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
