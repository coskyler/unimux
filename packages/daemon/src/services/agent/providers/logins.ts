import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { rpcError, type MethodParameters } from "@unimux/daemon-protocol";
import { RpcError } from "../../../errors.js";
import type { LoginContext } from "./types.js";

export interface LoginRecord {
  id: string;
  providerId: string;
  enabled: boolean;
  customName?: string;
  icon?: string;
  account?: string;
  organization?: string;
  retired?: boolean;
}

export class LoginStore {
  constructor(private db: DatabaseSync, private root: string) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS provider_settings (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS logins (id TEXT PRIMARY KEY, profile TEXT NOT NULL);
    `);
  }

  load() {
    return this.db.prepare("SELECT profile FROM logins ORDER BY rowid").all().map(row => JSON.parse(String(row.profile)) as LoginRecord);
  }

  enabled(providerId: string) {
    return this.db.prepare("SELECT enabled FROM provider_settings WHERE id=?").get(providerId)?.enabled !== 0;
  }

  setEnabled(providerId: string, enabled: boolean) {
    this.db.prepare("INSERT OR REPLACE INTO provider_settings VALUES (?, ?)").run(providerId, Number(enabled));
  }

  save(record: LoginRecord) {
    this.db.prepare("INSERT INTO logins VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET profile=excluded.profile")
      .run(record.id, JSON.stringify(record));
  }

  create({providerId, name, icon, enabled}: MethodParameters<"logins.create">): LoginRecord {
    return { id: randomUUID(), providerId, enabled: enabled ?? true, customName: name ?? undefined, icon: icon ?? undefined };
  }

  context(record: LoginRecord, changed: () => void): LoginContext {
    const directory = record.id === record.providerId ? undefined : join(this.root, "logins", record.id);
    if (directory && !record.retired) mkdirSync(directory, {recursive:true, mode:0o700});
    return {
      loginId: record.id, directory,
      verify: (account, organization) => {
        if (record.retired) throw new RpcError(rpcError.unavailable, "Login was removed");
        if (!account && !record.account && !directory) return;
        if (!account || (record.account && record.account !== account) ||
            (record.organization && organization && record.organization !== organization)) {
          throw new RpcError(rpcError.conflict, "Account changed or could not be verified. Sign in with the original account.");
        }
        if (!record.account || (organization && !record.organization)) {
          const next = { ...record, account, organization };
          this.save(next);
          Object.assign(record, next);
          changed();
        }
      },
    };
  }
}
