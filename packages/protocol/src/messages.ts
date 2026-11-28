import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 512 * 1024;
export const MAX_OUTPUT_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 64 * 1024;
const id = z.string().min(1).max(128);
const session = z.object({ sessionId: id }).strict();
const empty = z.object({}).strict().default({});
const response = z.union([
  z.object({ choice: id }).strict(),
  z.object({ answers: z.record(id, z.array(z.string().max(4096)).max(32)) }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);

export const requestEnvelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number().int()]),
  method: z.string().min(1).max(128),
  params: z.unknown().optional(),
}).strict();

export const methods = {
  hello: z.object({ version: z.number().int(), token: z.string().max(128) }).strict(),
  "providers.list": empty,
  "sessions.list": z.object({
    before: z.object({ createdAt: z.iso.datetime(), id }).strict().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict().default({}),
  "session.create": z.object({ provider: id, cwd: z.string().min(1).max(32768), model: id.optional() }).strict(),
  "session.subscribe": session,
  "session.unsubscribe": session,
  "session.history": session.extend({
    before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  "session.send": session.extend({ clientMessageId: id, text: z.string().min(1).max(MAX_PROMPT_CHARS) }),
  "session.interrupt": session.extend({ turnId: id }),
  "session.respond": session.extend({ requestId: id, response }),
  "session.close": session,
  "session.reopen": session,
} as const;

export const rpcError = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unauthorized: -32001,
  version: -32002,
  notFound: -32004,
  conflict: -32009,
  unavailable: -32010,
} as const;
