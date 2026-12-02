import { DatabaseSync } from "node:sqlite";
import { applyConversationEvent, conversationActivity, conversationItemId, mergeConversationItems, type ConversationItem, type PendingRequest, type Attachment } from "@unimux/agent-protocol";
import type { QueuedMessage, SessionEvent, SessionListCursor, SessionSummary, SteeringDelivery, ActivityUpdate } from "@unimux/agent-protocol";

const SESSION_ROWS = "SELECT sessions.*, options FROM sessions LEFT JOIN session_options ON session_id = id";
const BUSY_TIMEOUT_MS = 1000;
const CHECKPOINT_MS = 250;
const CONVERSATION_SCHEMA = `
  CREATE TABLE conversation_items (
    session_id TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL,
    sequence INTEGER NOT NULL, revision INTEGER NOT NULL, item TEXT NOT NULL,
    PRIMARY KEY(session_id,id)
  );
  CREATE INDEX conversation_anchors ON conversation_items(session_id,sequence);
`;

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
  private readonly staged = new Map<string, Map<string, ConversationItem>>();
  private readonly checkpoint: NodeJS.Timeout;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1 && version !== 2) throw new Error("Unsupported session database schema");
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
      if (version === 0) {
        this.db.exec(`
          BEGIN;
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, provider TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT,
            status TEXT NOT NULL, turn_id TEXT, native_id TEXT, sequence INTEGER NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          ${CONVERSATION_SCHEMA}
          CREATE TABLE receipts (
            session_id TEXT NOT NULL REFERENCES sessions(id),
            client_message_id TEXT NOT NULL, turn_id TEXT NOT NULL, prompt_hash TEXT NOT NULL,
            PRIMARY KEY (session_id, client_message_id)
          );
          PRAGMA user_version=2;
          COMMIT;
        `);
      }
      if (version === 1) {
        this.db.exec(`BEGIN;
          ${CONVERSATION_SCHEMA}
        `);
        try {
          for (const row of this.db.prepare("SELECT event FROM timeline ORDER BY session_id, sequence").iterate()) {
            const event = JSON.parse(String(row.event)) as SessionEvent;
            if (event.type === "message.assistant") { event.startSequence ??= event.sequence; event.startedAt ??= event.at; }
            this.saveEvent(event);
          }
          this.db.exec("DROP TABLE timeline; PRAGMA user_version=2; COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
      this.db.exec("CREATE TABLE IF NOT EXISTS session_options (session_id TEXT PRIMARY KEY REFERENCES sessions(id), options TEXT NOT NULL)");
      this.db.exec("CREATE TABLE IF NOT EXISTS queued_messages (session_id TEXT NOT NULL REFERENCES sessions(id), client_message_id TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(session_id, client_message_id))");
      this.db.exec("CREATE INDEX IF NOT EXISTS sessions_created ON sessions (created_at DESC, id DESC)");
      this.checkpoint = setInterval(() => {
        for (const id of this.staged.keys()) {
          const stored = this.get(id);
          if (!stored) continue;
          try { this.record(stored.summary, [], stored.sequence, { failIfBusy: true }); }
          catch (error) { if (!isDatabaseBusy(error)) console.error("Conversation checkpoint failed", error); }
        }
      }, CHECKPOINT_MS).unref();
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

  /** A new daemon cannot prove the fate of native input that was still in flight. */
  recoverSteering(): void {
    this.db.prepare(`UPDATE conversation_items SET item = json_set(item, '$.steering', json(?))
      WHERE json_extract(item, '$.type') = 'message.user'
      AND json_extract(item, '$.steering.status') IN ('pending', 'accepted')`)
      .run(JSON.stringify({ status: "uncertain", detail: "The daemon stopped before the provider confirmed reading this message." } satisfies SteeringDelivery));
  }

  unfinished(): StoredSession[] {
    const rows = this.db.prepare(`${SESSION_ROWS} WHERE turn_id IS NOT NULL`).all() as unknown as SessionRow[];
    return rows.map(readSession);
  }

  runningActivities(id: string, turnId: string): ActivityUpdate[] {
    return this.activeItems(id).flatMap(item => {
      if ((item.type !== "tool.updated" && item.type !== "activity.updated") || item.turnId !== turnId) return [];
      return [conversationActivity(item)!];
    });
  }

  item(sessionId:string,id:string): ConversationItem | undefined {
    return this.staged.get(sessionId)?.get(id) ?? this.readItem(sessionId,id);
  }

  private readItem(sessionId: string, id: string): ConversationItem | undefined {
    const row = this.db.prepare("SELECT item FROM conversation_items WHERE session_id=? AND id=?").get(sessionId,id);
    return row ? JSON.parse(String(row.item)) : undefined;
  }

  private saveItem(item: ConversationItem) {
    this.db.prepare("INSERT OR REPLACE INTO conversation_items VALUES (?,?,?,?,?)")
      .run(item.sessionId,item.id,item.sequence,item.revision,JSON.stringify(item));
  }

  private saveEvent(event: SessionEvent) {
    const id = conversationItemId(event);
    if (!id) return;
    const previous = this.readItem(event.sessionId,id);
    const next = applyConversationEvent(previous,event);
    if (next && next !== previous) this.saveItem(next);
  }

  stage(event: SessionEvent) {
    const id = conversationItemId(event);
    if (!id) return;
    const staged = this.staged.get(event.sessionId) ?? new Map<string, ConversationItem>();
    const next = applyConversationEvent(staged.get(id) ?? this.readItem(event.sessionId,id), event);
    if (next) {
      staged.set(id,next);
      this.staged.set(event.sessionId,staged);
    }
  }

  private items(id: string, condition = "1"): ConversationItem[] {
    const rows = this.db.prepare(`SELECT item FROM conversation_items WHERE session_id=? AND (${condition})`).all(id);
    return mergeConversationItems(rows.map(row => JSON.parse(String(row.item))), [...(this.staged.get(id)?.values() ?? [])]);
  }

  activeItems(id: string): ConversationItem[] {
    return this.items(id, "json_extract(item,'$.streaming') = 1 OR json_extract(item,'$.status')='running' OR json_extract(item,'$.type')='request.opened' AND json_extract(item,'$.resolution') IS NULL")
      .filter(item => item.type === "message.assistant" && item.streaming || (item.type === "tool.updated" || item.type === "activity.updated") && item.status === "running" || item.type === "request.opened" && !item.resolution);
  }

  attachment(id:string,attachmentId:string): Attachment | undefined {
    const row = this.db.prepare(`SELECT a.value AS attachment FROM conversation_items, json_each(item,'$.attachments') a
       WHERE session_id=? AND json_extract(a.value,'$.id')=? LIMIT 1`).get(id,attachmentId);
    return row ? JSON.parse(String(row.attachment)) : undefined;
  }

  pendingRequests(id: string): PendingRequest[] {
    return this.activeItems(id).flatMap(item => item.type === "request.opened" ? [item.request] : []);
  }

  recoverInteractions() {
    this.db.exec(`UPDATE conversation_items SET item=json_set(item,'$.resolution',json('{"status":"expired"}'))
      WHERE json_extract(item,'$.type')='request.opened' AND json_extract(item,'$.resolution') IS NULL
      AND COALESCE(json_extract(item,'$.request.responseMode'),'live') != 'message';
      UPDATE conversation_items SET item=json_set(json_remove(item,'$.streaming'),'$.interrupted',json('true'))
      WHERE json_extract(item,'$.streaming')=1;`);
  }

  setNativeId(id: string, nativeId: string): void {
    this.db.prepare("UPDATE sessions SET native_id = ? WHERE id = ?").run(nativeId, id);
  }

  receipt(sessionId: string, clientMessageId: string): { turn_id: string; prompt_hash: string } | undefined {
    return this.db.prepare(`
      SELECT turn_id, prompt_hash FROM receipts WHERE session_id = ? AND client_message_id = ?
    `).get(sessionId, clientMessageId) as { turn_id: string; prompt_hash: string } | undefined;
  }

  queued(id: string): QueuedMessage[] {
    return (this.db.prepare("SELECT message FROM queued_messages WHERE session_id = ? ORDER BY rowid").all(id) as { message: string }[])
      .map(row => JSON.parse(row.message) as QueuedMessage);
  }

  record(
    summary: SessionSummary,
    events: readonly SessionEvent[],
    sequence: number,
    options?: { receipt?: { clientMessageId: string; turnId: string; promptHash: string }; failIfBusy?: boolean; enqueue?: QueuedMessage; dequeue?: string },
  ): void {
    const receipt = options?.receipt;
    if (options?.failIfBusy) this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db.exec("BEGIN");
      try {
        const staged = this.staged.get(summary.id);
        for (const item of staged?.values() ?? []) {
          this.saveItem(item);
          sequence = Math.max(sequence,item.revision);
        }
        for (const event of events) this.saveEvent(event);
        this.db.prepare(`
          UPDATE sessions SET status = ?, turn_id = ?, sequence = MAX(sequence, ?), updated_at = ? WHERE id = ?
        `).run(summary.status === "waiting" && !summary.turnId ? "idle" : summary.status, summary.turnId, sequence, summary.updatedAt, summary.id);
        if (events.some((event) => event.type === "session.settings")) {
          this.db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(summary.model ?? null, summary.id);
          this.saveOptions(summary);
        }
        if (receipt) {
          this.db.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?)").run(
            summary.id, receipt.clientMessageId, receipt.turnId, receipt.promptHash,
          );
        }
        if (options?.enqueue) {
          this.db.prepare("INSERT INTO queued_messages VALUES (?, ?, ?)").run(summary.id, options.enqueue.clientMessageId, JSON.stringify(options.enqueue));
        }
        if (options?.dequeue) {
          this.db.prepare("DELETE FROM queued_messages WHERE session_id = ? AND client_message_id = ?").run(summary.id, options.dequeue);
        }
        this.db.exec("COMMIT");
        this.staged.delete(summary.id);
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
    timeline: ConversationItem[]; historyBefore: number | null;
  } {
    const rows = this.db.prepare(`
      SELECT item FROM conversation_items WHERE session_id = ? AND sequence < ?
      ORDER BY sequence DESC LIMIT ?
    `).all(id, before, limit + 1);
    const candidates = mergeConversationItems(rows.map(row=>JSON.parse(String(row.item))), [...(this.staged.get(id)?.values() ?? [])].filter(item=>item.sequence < before)).reverse();
    const timeline: ConversationItem[] = [];
    let bytes = 0;
    for (const item of candidates) {
      const size = Buffer.byteLength(JSON.stringify(item));
      if (timeline.length === limit || (timeline.length > 0 && bytes + size > 768 * 1024)) break;
      timeline.push(item);
      bytes += size;
    }
    return {
      historyBefore: candidates.length > timeline.length ? timeline.at(-1)?.sequence ?? null : null,
      timeline: timeline.reverse(),
    };
  }

  close(): void {
    clearInterval(this.checkpoint);
    this.db.close();
  }
}
