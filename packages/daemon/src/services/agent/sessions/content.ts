import type { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import type { ConversationItem } from "@unimux/daemon-protocol";

/** Threshold for separating a body from its timeline metadata, never a limit on
 * stored or readable content. Large bodies remain fully preserved in SQLite. */
const INLINE_CHARS = 16 * 1024;
export type ItemBody = Record<string, unknown>;

export function splitItem(item: ConversationItem): { metadata: ConversationItem; body?: ItemBody } {
  if (item.type === "request.opened" && item.resolution) {
    const body = {request:item.request,resolution:item.resolution};
    if (JSON.stringify(body).length <= INLINE_CHARS) return {metadata:item};
    const request = item.request;
    const response = item.resolution.response;
    const metadata = {...item,deferred:true,request:request.kind==="approval" ? {
      kind:request.kind,id:request.id,turnId:request.turnId,title:request.title,
      choices:response && "choice" in response ? request.choices.filter(choice=>choice.id===response.choice) : []
    } : request.kind==="question" ? {
      kind:request.kind,id:request.id,turnId:request.turnId,questions:[]
    } : {kind:request.kind,id:request.id,turnId:request.turnId,title:request.title},resolution:{status:item.resolution.status}};
    return {metadata:metadata as ConversationItem,body};
  }
  const fields = item.type === "message.assistant" || item.type === "message.user" ? ["text"] :
    item.type === "tool.updated" || item.type === "activity.updated" ? ["detail", "output", "fileChanges", "paths", "steps", "target", "progress"] : [];
  const record = item as unknown as Record<string, unknown>;
  const body: ItemBody = {};
  let size = 0;
  for (const field of fields) {
    const value = record[field];
    if (value === undefined) continue;
    body[field] = value;
    size += typeof value === "string" ? value.length : JSON.stringify(value).length;
  }
  if (size <= INLINE_CHARS) return { metadata: item };
  const metadata: Record<string, unknown> = { ...record, deferred: true };
  for (const field of fields) delete metadata[field];
  if (item.type === "message.assistant" && item.streaming) metadata.textLength = item.text.length;
  if (typeof record.text === "string") metadata.text = record.text.slice(0, 2048);
  if (typeof record.target === "string") metadata.target = record.target.slice(0, 256);
  if (typeof record.progress === "string") metadata.progress = record.progress.slice(0, 256);
  return { metadata: metadata as unknown as ConversationItem, body };
}

export function itemMetadata(item: ConversationItem) { return splitItem(item).metadata; }

export function hydrateItem(metadata: ConversationItem, body: ItemBody): ConversationItem {
  if (metadata.type === "message.assistant") {
    const { deferred: _, textLength: _length, ...rest } = metadata;
    return { ...rest, ...body } as ConversationItem;
  }
  const { deferred: _, ...rest } = metadata;
  return { ...rest, ...body } as ConversationItem;
}

const BODY_CHUNK_BYTES = 128 * 1024;

/** Body pages are stored separately from canonical item metadata. The owner
 * commits both inside the same session transaction; unchanged chunks of a
 * streaming body need not be rewritten on every checkpoint. */
export class ConversationBodies {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_bodies (
        session_id TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER NOT NULL,
        size INTEGER NOT NULL, PRIMARY KEY(session_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS conversation_body_chunks (
        session_id TEXT NOT NULL, item_id TEXT NOT NULL, offset INTEGER NOT NULL,
        data BLOB NOT NULL, PRIMARY KEY(session_id,item_id,offset),
        FOREIGN KEY(session_id,item_id) REFERENCES conversation_bodies(session_id,item_id) ON DELETE CASCADE
      );
    `);
  }

  save(item: ConversationItem, body: ItemBody | undefined) {
    const scope = [item.sessionId,item.id] as const;
    if (!body) {
      this.db.prepare("DELETE FROM conversation_bodies WHERE session_id=? AND item_id=?").run(...scope);
      return;
    }
    const bytes = Buffer.from(JSON.stringify(body));
    this.db.prepare(`INSERT INTO conversation_bodies VALUES (?,?,?,?)
      ON CONFLICT(session_id,item_id) DO UPDATE SET revision=excluded.revision,size=excluded.size`)
      .run(...scope,item.revision,bytes.length);
    const put = this.db.prepare(`INSERT INTO conversation_body_chunks VALUES (?,?,?,?)
      ON CONFLICT(session_id,item_id,offset) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`);
    for (let offset=0;offset<bytes.length;offset+=BODY_CHUNK_BYTES)
      put.run(...scope,offset,bytes.subarray(offset,offset+BODY_CHUNK_BYTES));
    this.db.prepare("DELETE FROM conversation_body_chunks WHERE session_id=? AND item_id=? AND offset>=?").run(...scope,bytes.length);
  }

  read(item: ConversationItem): ItemBody {
    const decoder = new StringDecoder("utf8");
    const header = this.db.prepare("SELECT size FROM conversation_bodies WHERE session_id=? AND item_id=? AND revision=?")
      .get(item.sessionId,item.id,item.revision);
    if (!header) throw new Error("Conversation payload is missing");
    const parts: string[] = [];
    let size = 0;
    for (const row of this.db.prepare("SELECT data FROM conversation_body_chunks WHERE session_id=? AND item_id=? ORDER BY offset").iterate(item.sessionId,item.id)) {
      if (!(row.data instanceof Uint8Array)) throw new Error("Invalid conversation payload");
      size += row.data.length;
      parts.push(decoder.write(Buffer.from(row.data)));
    }
    if (size !== header.size) throw new Error("Conversation payload is incomplete");
    parts.push(decoder.end());
    return JSON.parse(parts.join(""));
  }

  page(sessionId:string,id:string,revision:number,offset:number) {
    const start = Math.floor(offset/BODY_CHUNK_BYTES)*BODY_CHUNK_BYTES;
    const row = this.db.prepare(`SELECT size, data FROM conversation_bodies
      JOIN conversation_body_chunks USING(session_id,item_id)
      WHERE session_id=? AND item_id=? AND revision=? AND offset=?`).get(sessionId,id,revision,start);
    if (!row || !(row.data instanceof Uint8Array) || offset-start >= row.data.length) return;
    return {size:Number(row.size),data:Buffer.from(row.data.subarray(offset-start)).toString("base64")};
  }
}
