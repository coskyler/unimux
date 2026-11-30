import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionListCursor, SessionSummary, ToolUpdate } from "@unimux/agent-protocol";

const SESSION_ROWS = "SELECT sessions.*, options FROM sessions LEFT JOIN session_options ON session_id = id";
const BUSY_TIMEOUT_MS = 1000;

export function isDatabaseBusy(error: unknown): boolean {
  // SQLite extended result codes keep the primary code in the low byte.
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const code = error.errcode & 0xff;
  return code === 5 || code === 6;
}

interface SessionRow {
  id: string;
  provider: string;
  cwd: string;
  options: string | null;
  model: string | null;
  status: SessionSummary["status"];
  turn_id: string | null;
  native_id: string | null;
  sequence: number;
  created_at: string;
  updated_at: string;
}

export interface StoredSession {
  summary: SessionSummary;
  nativeId?: string;
  sequence: number;
}

function readSession(row: SessionRow): StoredSession {
  return {
    summary: {
      id: row.id,
      provider: row.provider,
      cwd: row.cwd,
      ...JSON.parse(row.options ?? "{}"),
      model: row.model ?? undefined,
      status: row.status,
      turnId: row.turn_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    nativeId: row.native_id ?? undefined,
    sequence: row.sequence,
  };
}

export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error("Unsupported session database schema");
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
      if (version === 0) {
        this.db.exec(`
          BEGIN;
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT,
            status TEXT NOT NULL, turn_id TEXT, native_id TEXT, sequence INTEGER NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE timeline (
            session_id TEXT NOT NULL REFERENCES sessions(id),
            sequence INTEGER NOT NULL, event TEXT NOT NULL,
            PRIMARY KEY (session_id, sequence)
          );
          CREATE TABLE receipts (
            session_id TEXT NOT NULL REFERENCES sessions(id),
            client_message_id TEXT NOT NULL, turn_id TEXT NOT NULL, prompt_hash TEXT NOT NULL,
            PRIMARY KEY (session_id, client_message_id)
          );
          PRAGMA user_version=1;
          COMMIT;
        `);
      }
      this.db.exec("CREATE TABLE IF NOT EXISTS session_options (session_id TEXT PRIMARY KEY REFERENCES sessions(id), options TEXT NOT NULL)");
      this.db.exec("CREATE INDEX IF NOT EXISTS sessions_created ON sessions (created_at DESC, id DESC)");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  create(session: SessionSummary): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`
        INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      `).run(session.id, session.provider, session.cwd, session.model ?? null,
        session.status, session.turnId, session.createdAt, session.updatedAt);
      this.saveOptions(session);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private saveOptions({ id, effort, agentMode, speed, permissions }: SessionSummary) {
    this.db.prepare("INSERT OR REPLACE INTO session_options VALUES (?, ?)").run(id,
      JSON.stringify({ effort, agentMode, speed, permissions }));
  }

  get(id: string): StoredSession | undefined {
    const row = this.db.prepare(`${SESSION_ROWS} WHERE id = ?`).get(id) as unknown as SessionRow | undefined;
    return row && readSession(row);
  }

  *list(before?: SessionListCursor): Iterable<SessionSummary> {
    const order = "ORDER BY created_at DESC, id DESC";
    const rows = (before
      ? this.db.prepare(`${SESSION_ROWS} WHERE (created_at, id) < (?, ?) ${order}`).iterate(before.createdAt, before.id)
      : this.db.prepare(`${SESSION_ROWS} ${order}`).iterate()) as Iterable<unknown>;
    for (const row of rows) yield readSession(row as SessionRow).summary;
  }

  unfinished(): StoredSession[] {
    const rows = this.db.prepare(`${SESSION_ROWS} WHERE turn_id IS NOT NULL`).all() as unknown as SessionRow[];
    return rows.map(readSession);
  }

  runningTools(id: string, turnId: string): ToolUpdate[] {
    const rows = this.db.prepare(`
      WITH latest AS (
        SELECT event, sequence, ROW_NUMBER() OVER (
          PARTITION BY json_extract(event, '$.itemId') ORDER BY sequence DESC
        ) AS position
        FROM timeline
        WHERE session_id = ? AND json_extract(event, '$.turnId') = ?
          AND json_extract(event, '$.type') = 'tool.updated'
      )
      SELECT event FROM latest
      WHERE position = 1 AND json_extract(event, '$.status') = 'running'
      ORDER BY sequence
    `).all(id, turnId) as { event: string }[];
    return rows.map(({ event }) => JSON.parse(event) as ToolUpdate);
  }

  setNativeId(id: string, nativeId: string): void {
    this.db.prepare("UPDATE sessions SET native_id = ? WHERE id = ?").run(nativeId, id);
  }

  receipt(sessionId: string, clientMessageId: string): { turn_id: string; prompt_hash: string } | undefined {
    return this.db.prepare(`
      SELECT turn_id, prompt_hash FROM receipts WHERE session_id = ? AND client_message_id = ?
    `).get(sessionId, clientMessageId) as { turn_id: string; prompt_hash: string } | undefined;
  }

  record(
    summary: SessionSummary,
    events: readonly SessionEvent[],
    sequence: number,
    options?: { receipt?: { clientMessageId: string; turnId: string; promptHash: string }; failIfBusy?: boolean },
  ): void {
    const receipt = options?.receipt;
    if (options?.failIfBusy) this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db.exec("BEGIN");
      try {
        const append = this.db.prepare("INSERT INTO timeline VALUES (?, ?, ?)");
        for (const event of events) append.run(summary.id, event.sequence, JSON.stringify(event));
        this.db.prepare(`
          UPDATE sessions SET status = ?, turn_id = ?, sequence = ?, updated_at = ? WHERE id = ?
        `).run(summary.status, summary.turnId, sequence, summary.updatedAt, summary.id);
        if (events.some((event) => event.type === "session.settings")) {
          this.db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(summary.model ?? null, summary.id);
          this.saveOptions(summary);
        }
        if (receipt) {
          this.db.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?)").run(
            summary.id, receipt.clientMessageId, receipt.turnId, receipt.promptHash,
          );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        // Some SQLite errors roll back the transaction themselves.
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (options?.failIfBusy) this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  history(id: string, before = Number.MAX_SAFE_INTEGER, limit = 100): {
    timeline: SessionEvent[]; historyBefore: number | null;
  } {
    const rows = this.db.prepare(`
      SELECT event FROM timeline WHERE session_id = ? AND sequence < ?
      ORDER BY sequence DESC LIMIT ?
    `).iterate(id, before, limit + 1) as Iterable<{ event: string }>;
    const timeline: SessionEvent[] = [];
    let bytes = 0;
    let hasMore = false;
    for (const row of rows) {
      const size = Buffer.byteLength(row.event);
      if (timeline.length === limit || (timeline.length > 0 && bytes + size > 768 * 1024)) {
        hasMore = true;
        break;
      }
      const event = JSON.parse(row.event) as SessionEvent;
      if (event.type === "message.assistant") {
        event.startSequence ??= event.sequence;
        event.startedAt ??= event.at;
      }
      timeline.push(event);
      bytes += size;
    }
    return {
      historyBefore: hasMore ? timeline.at(-1)?.sequence ?? null : null,
      timeline: timeline.reverse(),
    };
  }

  close(): void {
    this.db.close();
  }
}
