import { z } from "zod";
import { MAX_PROMPT_CHARS } from "./constants.js";

const id = z.string().min(1).max(128);
const settings = z.object({
  model: id.optional(), effort: id.optional(), speed: id.optional(),
  permissions: id.optional(), agentMode: id.optional(),
}).strict();
const session = z.object({ sessionId: id }).strict();
const cwd = z.string().min(1).max(32768);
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
  "provider.usage.watch": z.object({ provider: id, enabled: z.boolean() }).strict(),
  "provider.details": z.object({ provider: id }).strict(),
  "session.configure": session.extend({ settings }),
  "provider.auth": z.union([
    z.object({ provider: id, action: z.enum(["status", "start", "cancel"]) }).strict(),
    z.object({ provider: id, action: z.literal("code"), code: z.string().min(1).max(2048).regex(/^[!-~]+$/) }).strict(),
  ]),
  "provider.commands": z.union([
    session,
    z.object({ provider: id, cwd }).strict(),
  ]),
  "sessions.list": z.object({
    before: z.object({ createdAt: z.iso.datetime(), id }).strict().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict().default({}),
  "session.create": settings.extend({ sessionId: id.optional(), provider: id, cwd }),
  "session.subscribe": session,
  "session.unsubscribe": session,
  "session.history": session.extend({
    before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  "session.send": session.extend({
    clientMessageId: id, text: z.string().min(1).max(MAX_PROMPT_CHARS), literal: z.literal(true).optional(),
  }),
  "session.command": session.extend({
    clientMessageId: id, commandId: id, args: z.string().max(MAX_PROMPT_CHARS),
  }),
  "session.interrupt": session.extend({ turnId: id }),
  "session.respond": session.extend({ requestId: id, response }),
  "session.close": session,
  "session.reopen": session,
} as const;

export type MethodParameters<Method extends keyof typeof methods> = z.input<(typeof methods)[Method]>;
