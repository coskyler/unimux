import { LoginStore } from "../providers/logins.js";
import { dirname } from "node:path";
import { splitItem, itemMetadata, hydrateItem, ConversationBodies } from "./content.js";
import { DatabaseSync } from "node:sqlite";
import { isConversationItemActive, holdsCompletion, applyConversationEvent, conversationActivity, conversationItemId, mergeConversationItems, type ConversationItem, type PendingRequest, type Attachment } from "@unimux/daemon-protocol";
import { finishedTurn, type SessionListEntry } from "@unimux/daemon-protocol";
import type { ContextWindow, FinishedTurn, Observation, QueuedMessage, SessionEvent, SessionListCursor, SessionSummary, SteeringDelivery, ActivityUpdate } from "@unimux/daemon-protocol";

const SESSION_FROM = "FROM sessions LEFT JOIN session_options ON session_options.session_id = sessions.id";
const SESSION_ROWS = "SELECT sessions.*, options " + SESSION_FROM;
const BUSY_TIMEOUT_MS = 1000;
const CHECKPOINT_MS = 250;
const TEXT_PAGE_CHARS = 64 * 1024;

interface StagedItem {
  item: ConversationItem;
  metadata: ConversationItem;
  checkpointed: boolean;
  tail?: string;
}
const FINISHED_TURN = "json_extract(item,'$.type')='session.status' AND json_extract(item,'$.completionDeferred') IS NULL AND json_extract(item,'$.overlapping') IS NULL AND json_extract(item,'$.outcome') IN ('completed','failed')";
const OPEN_REQUEST = "json_extract(item,'$.type')='request.opened' AND json_extract(item,'$.resolution') IS NULL";
const LIST_ROWS = `SELECT sessions.*, options, read_through,
  (SELECT sequence FROM conversation_items WHERE session_id=sessions.id AND ${OPEN_REQUEST} ORDER BY sequence DESC LIMIT 1) AS pending,
  (SELECT revision FROM conversation_items WHERE session_id=sessions.id AND ${FINISHED_TURN} ORDER BY sequence DESC LIMIT 1) AS finished
  ${SESSION_FROM} LEFT JOIN session_reads ON session_reads.session_id = sessions.id`;
const ACTIVE_BACKGROUND = "(json_extract(item,'$.type')='background.updated' AND json_extract(item,'$.work.status') IN ('running','finishing'))";
const PENDING_REPORT = "json_extract(item,'$.work.reportPending')=1";
const ACTIVE_ITEM = `
  ${ACTIVE_BACKGROUND}
  OR json_extract(item,'$.streaming')=1
  OR json_extract(item,'$.status')='running'
  OR (${OPEN_REQUEST})
  OR json_extract(item,'$.steering.status') IN ('pending','accepted')`;

export interface HistoryQuery {
  before?: number;
  after?: number;
  limit?: number;
}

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
  title: string | null;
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

interface ListRow extends SessionRow {
  read_through: number | null;
  pending: number | null;
  finished: number | null;
}

function readListEntry(row: ListRow): SessionListEntry {
  return {
    ...readSession(row).summary,
    workState: row.pending && row.status !== "closed" ? "waiting" : "idle",
    unread: row.read_through !== null && Math.max(row.pending ?? 0, row.finished ?? 0) > row.read_through,
  };
}

function readSession(row: SessionRow): StoredSession {
  return {
    summary: {
      id: row.id,
      loginId: row.provider,
      ...(row.title && { title: row.title }),
      cwd: row.cwd,
      options: JSON.parse(row.options ?? "{}"),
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
  readonly logins: LoginStore;
  private readonly db: DatabaseSync;
  private readonly bodies: ConversationBodies;
  private readonly staged = new Map<string, Map<string, StagedItem>>();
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
      if (!this.db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "title")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN title TEXT");
      }
      this.logins = new LoginStore(this.db, dirname(path));
      this.bodies = new ConversationBodies(this.db);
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
      this.db.exec("CREATE TABLE IF NOT EXISTS provider_title_models (provider TEXT PRIMARY KEY, model TEXT NOT NULL)");
      this.db.exec(`CREATE INDEX IF NOT EXISTS conversation_messages ON conversation_items(session_id,sequence)
        WHERE json_extract(item,'$.type') IN ('message.user','message.assistant')`);
      this.db.exec("CREATE TABLE IF NOT EXISTS session_options (session_id TEXT PRIMARY KEY REFERENCES sessions(id), options TEXT NOT NULL)");
      this.db.exec("CREATE TABLE IF NOT EXISTS session_reads (session_id TEXT PRIMARY KEY REFERENCES sessions(id), read_through INTEGER NOT NULL)");
      this.db.exec("CREATE TABLE IF NOT EXISTS queued_messages (session_id TEXT NOT NULL REFERENCES sessions(id), client_message_id TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(session_id, client_message_id))");
      this.db.exec("CREATE TABLE IF NOT EXISTS queue_withdrawals (session_id TEXT NOT NULL REFERENCES sessions(id), client_message_id TEXT NOT NULL, withdrawal_id TEXT NOT NULL, PRIMARY KEY(session_id, client_message_id))");
      this.db.exec("CREATE TABLE IF NOT EXISTS session_context (session_id TEXT PRIMARY KEY REFERENCES sessions(id), observation TEXT NOT NULL)");
      this.db.exec("CREATE INDEX IF NOT EXISTS sessions_created ON sessions (created_at DESC, id DESC)");
      this.db.exec(`CREATE INDEX IF NOT EXISTS conversation_active ON conversation_items(session_id) WHERE ${ACTIVE_ITEM}`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS conversation_background_gate ON conversation_items(session_id) WHERE ${ACTIVE_BACKGROUND} OR ${PENDING_REPORT}`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS conversation_finished ON conversation_items(session_id,sequence) WHERE ${FINISHED_TURN}`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS conversation_pending ON conversation_items(session_id,sequence) WHERE ${OPEN_REQUEST}`);
      this.checkpoint = setInterval(() => {
        for (const id of this.pendingCheckpoints()) {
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

  loginBusy(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM sessions s WHERE s.provider=? AND
      (s.status IN ('running','waiting') OR EXISTS (SELECT 1 FROM queued_messages WHERE session_id=s.id)
      OR EXISTS (SELECT 1 FROM conversation_items WHERE session_id=s.id AND (${ACTIVE_BACKGROUND} OR ${PENDING_REPORT}))
      OR EXISTS (SELECT 1 FROM conversation_items WHERE session_id=s.id AND (${ACTIVE_ITEM})
        AND json_extract(item,'$.type')='request.opened')) LIMIT 1`).get(id);
  }

  titleModel(loginId: string) {
    return this.db.prepare("SELECT model FROM provider_title_models WHERE provider=?").get(loginId)?.model as string | undefined;
  }

  saveTitleModel(loginId: string, override: string | undefined) {
    if (override === undefined) this.db.prepare("DELETE FROM provider_title_models WHERE provider=?").run(loginId);
    else this.db.prepare("INSERT OR REPLACE INTO provider_title_models VALUES (?,?)").run(loginId, override);
  }

  precedingMessages(sessionId: string, sequence: number, limit: number) {
    const rows = this.db.prepare(`SELECT item FROM conversation_items WHERE session_id=? AND sequence<?
      AND json_extract(item,'$.type') IN ('message.user','message.assistant')
      AND json_extract(item,'$.superseded') IS NULL
      ORDER BY sequence DESC LIMIT ?`).all(sessionId, sequence, limit);
    return rows.reverse().map(row => JSON.parse(String(row.item)) as Extract<ConversationItem, {type: "message.user" | "message.assistant"}>);
  }

  context(id: string): Observation<ContextWindow> | undefined {
    const row = this.db.prepare("SELECT observation FROM session_context WHERE session_id = ?").get(id);
    return row ? JSON.parse(String(row.observation)) as Observation<ContextWindow> : undefined;
  }

  saveContext(id: string, context: Observation<ContextWindow>): void {
    if (!context.value) this.db.prepare("DELETE FROM session_context WHERE session_id = ?").run(id);
    else this.db.prepare("INSERT INTO session_context VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET observation = excluded.observation")
      .run(id, JSON.stringify(context));
  }

  create(session: SessionSummary): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`
        INSERT INTO sessions (id, provider, cwd, model, status, turn_id, created_at, updated_at, sequence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
      `).run(session.id, session.loginId, session.cwd, session.model ?? null,
        session.status, session.turnId, session.createdAt, session.updatedAt);
      this.saveOptions(session);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private saveOptions({ id, options }: SessionSummary) {
    this.db.prepare("INSERT OR REPLACE INTO session_options VALUES (?, ?)").run(id,
      JSON.stringify(options ?? {}));
  }

  get(id: string): StoredSession | undefined {
    const row = this.db.prepare(`${SESSION_ROWS} WHERE id = ?`).get(id) as unknown as SessionRow | undefined;
    return row && readSession(row);
  }

  *list(before?: SessionListCursor): Iterable<SessionListEntry> {
    const order = "ORDER BY created_at DESC, id DESC";
    const rows = (before
      ? this.db.prepare(`${LIST_ROWS} WHERE (created_at, id) < (?, ?) ${order}`).iterate(before.createdAt, before.id)
      : this.db.prepare(`${LIST_ROWS} ${order}`).iterate()) as Iterable<unknown>;
    for (const row of rows) yield readListEntry(row as ListRow);
  }

  listEntry(id: string): SessionListEntry {
    return readListEntry(this.db.prepare(`${LIST_ROWS} WHERE id = ?`).get(id) as unknown as ListRow);
  }

  markRead(id: string, through: number): boolean {
    return this.db.prepare(`UPDATE session_reads SET read_through = ?
      WHERE session_id = ? AND read_through < ? AND ? <= (SELECT sequence FROM sessions WHERE id = ?)`)
      .run(through, id, through, through, id).changes > 0;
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
    return this.staged.get(sessionId)?.get(id)?.item ?? this.readItem(sessionId,id);
  }

  private storedMetadata(sessionId: string, id: string): ConversationItem | undefined {
    const row = this.db.prepare("SELECT item FROM conversation_items WHERE session_id=? AND id=?").get(sessionId,id);
    return row && JSON.parse(String(row.item)) as ConversationItem;
  }

  private readItem(sessionId: string, id: string): ConversationItem | undefined {
    const item = this.storedMetadata(sessionId,id);
    if (!item?.deferred) return item;
    return hydrateItem(item, this.bodies.read(item));
  }

  private saveItem(item: ConversationItem) {
    const { metadata, body } = splitItem(item);
    this.bodies.save(item,body);
    this.db.prepare("INSERT OR REPLACE INTO conversation_items VALUES (?,?,?,?,?)")
      .run(item.sessionId,item.id,item.sequence,item.revision,JSON.stringify(metadata));
  }

  wireEvent(event: SessionEvent): SessionEvent {
    const id = conversationItemId(event);
    if (!id) return event;
    const staged = this.staged.get(event.sessionId)?.get(id);
    const metadata = staged?.metadata ?? this.storedMetadata(event.sessionId,id);
    if (metadata?.deferred && metadata.revision === event.sequence)
      return { type: "conversation.item", item: metadata, sessionId: event.sessionId, sequence: event.sequence, at: event.at };
    return event;
  }

  streamingText(sessionId: string, id: string, revision: number, offset: number) {
    const staged = this.staged.get(sessionId)?.get(id);
    const item = staged?.item ?? this.storedMetadata(sessionId,id);
    if (item?.type !== "message.assistant" || !item.streaming || item.revision < revision || revision < item.sequence) return;
    const source = item.deferred ? this.bodies.read(item).text : item.text;
    if (typeof source !== "string" || offset > source.length) return;
    const length = source.length;
    const tail = staged?.tail ?? "";
    const inTail = offset - (length - tail.length);
    const text = inTail >= 0 ? tail.slice(inTail, inTail + TEXT_PAGE_CHARS) : source.slice(offset, offset + TEXT_PAGE_CHARS);
    return { text, length };
  }

  readPayload(sessionId: string, id: string, revision: number, offset: number) {
    const staged = this.staged.get(sessionId)?.get(id);
    if (staged && !staged.checkpointed) {
      if (staged.item.revision !== revision) return;
      const stored = this.get(sessionId);
      if (!stored) return;
      this.record(stored.summary, [], stored.sequence, { failIfBusy: true });
    }
    return this.bodies.page(sessionId,id,revision,offset);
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
    const staged = this.staged.get(event.sessionId) ?? new Map<string, StagedItem>();
    const prior = staged.get(id);
    const next = applyConversationEvent(prior?.item ?? this.readItem(event.sessionId,id), event);
    if (next) {
      // Reuse the fixed preview while deltas append. Slicing a growing rope for
      // its first 2 KiB can otherwise flatten the entire response on every token.
      const metadata = next.type === "message.assistant" && next.streaming && prior?.metadata.type === "message.assistant" && prior.metadata.deferred
        ? { ...next, deferred: true as const, text: prior.metadata.text, textLength: next.text.length } : itemMetadata(next);
      // The newest suffix serves following readers without flattening the prefix.
      let tail: string | undefined;
      if (event.type === "message.delta" && metadata.deferred) {
        const previousTail = prior?.tail ?? "";
        tail = previousTail.length + event.delta.length <= TEXT_PAGE_CHARS
          ? previousTail + event.delta : event.delta.slice(-TEXT_PAGE_CHARS);
      }
      staged.set(id, { item: next, metadata, checkpointed: false, tail });
      this.staged.set(event.sessionId,staged);
    }
  }

  private items(id: string, condition: string, metadataOnly: boolean): ConversationItem[] {
    const rows = this.db.prepare(`SELECT item FROM conversation_items WHERE session_id=? AND (${condition})`).all(id);
    return mergeConversationItems(rows.map(row => {
      const item = JSON.parse(String(row.item)) as ConversationItem;
      return !metadataOnly && item.deferred ? this.readItem(id,item.id)! : item;
    }), [...(this.staged.get(id)?.values() ?? [])].map(entry=>metadataOnly ? entry.metadata : entry.item));
  }

  activeItems(id: string, metadataOnly = false): ConversationItem[] {
    return this.items(id, ACTIVE_ITEM, metadataOnly)
      .filter(isConversationItemActive);
  }

  attachment(id:string,file:Attachment): Attachment | undefined {
    const row = this.db.prepare(`SELECT a.value AS attachment FROM conversation_items, json_each(item,'$.attachments') a
       WHERE session_id=? AND json_extract(a.value,'$.id')=? AND json_extract(a.value,'$.name')=?
       AND json_extract(a.value,'$.mimeType')=? AND json_extract(a.value,'$.size')=? LIMIT 1`).get(id,file.id,file.name,file.mimeType,file.size);
    return row ? JSON.parse(String(row.attachment)) : undefined;
  }

  pendingRequests(id: string): PendingRequest[] {
    return this.activeItems(id,true).flatMap(item => item.type === "request.opened" ? [item.request] : []);
  }

  backgroundWork(id: string) {
    return this.items(id, `${ACTIVE_BACKGROUND} OR ${PENDING_REPORT}`, true)
      .flatMap(item => item.type === "background.updated" && (item.work.reportPending || ["running","finishing"].includes(item.work.status)) ? [item.work] : []);
  }

  holdsCompletion(id: string) { return this.backgroundWork(id).some(holdsCompletion); }

  latestFinishedTurn(id: string): FinishedTurn | undefined {
    const row = this.db.prepare(`SELECT revision AS sequence, json_extract(item,'$.turnId') AS turnId,
      json_extract(item,'$.outcome') AS outcome FROM conversation_items
      WHERE session_id=? AND ${FINISHED_TURN} ORDER BY conversation_items.sequence DESC LIMIT 1`).get(id) as unknown as FinishedTurn | undefined;
    return row && { ...row };
  }

  recoverBackgroundWork() {
    // The new daemon has no native authority over tasks owned by the old runtime.
    const condition = `${ACTIVE_BACKGROUND} OR ${PENDING_REPORT}`;
    const sessions = this.db.prepare(`SELECT DISTINCT session_id FROM conversation_items WHERE ${condition}`).all();
    const at = new Date().toISOString();
    for (const row of sessions) {
      const sessionId = String(row.session_id);
      const session = this.get(sessionId)!;
      let sequence = session.sequence;
      const updates: SessionEvent[] = [];
      for (const item of this.items(sessionId, condition, true)) {
        if (item.type !== "background.updated") continue;
        const { canStop: _, reportPending: _report, ...work } = item.work;
        updates.push({ type: "background.updated", turnId: item.turnId, sessionId, sequence: ++sequence, at,
          work: { ...work, status: "unconfirmed", endedAt: at } });
      }
      this.record(session.summary, updates, sequence);
    }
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

  withdrawal(id: string, clientMessageId: string) {
    return this.db.prepare("SELECT withdrawal_id FROM queue_withdrawals WHERE session_id = ? AND client_message_id = ?").get(id, clientMessageId)?.withdrawal_id;
  }

  queueHeadId(id: string) {
    return this.db.prepare("SELECT client_message_id FROM queued_messages WHERE session_id = ? ORDER BY rowid LIMIT 1")
      .get(id)?.client_message_id as string | undefined;
  }

  queued(id: string): QueuedMessage[] {
    return (this.db.prepare("SELECT message FROM queued_messages WHERE session_id = ? ORDER BY rowid").all(id) as { message: string }[])
      .map(row => JSON.parse(row.message) as QueuedMessage);
  }

  record(
    summary: SessionSummary,
    events: readonly SessionEvent[],
    sequence: number,
    options?: { receipt?: { clientMessageId: string; turnId: string; promptHash: string }; failIfBusy?: boolean; enqueue?: QueuedMessage; dequeue?: string; withdrawalId?: string; promoteTurnId?: string },
  ): void {
    const receipt = options?.receipt;
    if (options?.failIfBusy) this.db.exec("PRAGMA busy_timeout = 0");
    try {
      this.db.exec("BEGIN");
      try {
        const staged = this.staged.get(summary.id);
        for (const {item, checkpointed} of staged?.values() ?? []) {
          if (checkpointed) continue;
          this.saveItem(item);
          sequence = Math.max(sequence,item.revision);
        }
        for (const event of events) this.saveEvent(event);
        // Start tracking at the first new notice. Older history is already read.
        if (events.some(event => event.type === "request.opened" || finishedTurn(event))) {
          this.db.prepare("INSERT OR IGNORE INTO session_reads SELECT id, sequence FROM sessions WHERE id = ?").run(summary.id);
        }
        this.db.prepare(`
          UPDATE sessions SET status = ?, turn_id = ?, sequence = MAX(sequence, ?), updated_at = ? WHERE id = ?
        `).run(summary.status === "waiting" && !summary.turnId ? "idle" : summary.status, summary.turnId, sequence, summary.updatedAt, summary.id);
        if (events.some((event) => event.type === "session.settings")) {
          this.db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(summary.model ?? null, summary.id);
          this.saveOptions(summary);
        }
        if (events.some(event => event.type === "session.title")) {
          this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(summary.title!, summary.id);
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
          if (options.withdrawalId) this.db.prepare("INSERT INTO queue_withdrawals VALUES (?, ?, ?)").run(summary.id, options.dequeue, options.withdrawalId);
          if (options.promoteTurnId) this.db.prepare("UPDATE receipts SET turn_id = ? WHERE session_id = ? AND client_message_id = ?").run(options.promoteTurnId, summary.id, options.dequeue);
          this.db.prepare("DELETE FROM queued_messages WHERE session_id = ? AND client_message_id = ?").run(summary.id, options.dequeue);
        }
        this.db.exec("COMMIT");
        if (staged) {
          for (const event of events) {
            const id = conversationItemId(event);
            if (id) staged.delete(id);
          }
          for (const [id, entry] of staged) {
            if (entry.metadata.type === "message.assistant" && entry.metadata.streaming && entry.metadata.deferred) entry.checkpointed = true;
            else staged.delete(id);
          }
          if (!staged.size) this.staged.delete(summary.id);
        }
      } catch (error) {
        // Some SQLite errors roll back the transaction themselves.
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (options?.failIfBusy) this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  history(id: string, { before = Number.MAX_SAFE_INTEGER, after, limit = 100 }: HistoryQuery = {}) {
    const lower = after ?? 0;
    const order = after === undefined ? "DESC" : "ASC";
    const rows = this.db.prepare(`
      SELECT item FROM conversation_items WHERE session_id = ? AND sequence > ? AND sequence < ?
      ORDER BY sequence ${order} LIMIT ?
    `).all(id, lower, before, limit + 1);
    const staged = [...(this.staged.get(id)?.values() ?? [])].map(entry => entry.metadata)
      .filter(item => item.sequence > lower && item.sequence < before);
    const candidates = mergeConversationItems(rows.map(row => JSON.parse(String(row.item))), staged);
    const timeline = after === undefined ? candidates.slice(-limit) : candidates.slice(0, limit);
    return {
      timeline,
      historyBefore: after === undefined && candidates.length > limit ? timeline[0]!.sequence : null,
    };
  }

  private *pendingCheckpoints() {
    for (const [id, entries] of this.staged) {
      for (const entry of entries.values()) {
        if (!entry.checkpointed) {
          yield id;
          break;
        }
      }
    }
  }

  flushStaged(): void {
    for (const id of this.pendingCheckpoints()) {
      const session = this.get(id)!;
      this.record(session.summary, [], session.sequence, { failIfBusy: true });
    }
  }

  close(): void {
    clearInterval(this.checkpoint);
    this.db.close();
  }
}
