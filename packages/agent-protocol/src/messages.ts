import { z } from "zod";

const id = z.string().min(1);
export const optionSelectionsSchema = z.record(id, z.union([id, z.boolean()]));
const settings = z.object({ model: id.optional(), options: optionSelectionsSchema.optional() }).strict();
const session = z.object({ sessionId: id }).strict();
const cwd = z.string().min(1).max(32768);
const empty = z.object({}).strict().default({});
export const attachmentSchema = z.object({ id, name: z.string().min(1), mimeType: z.string().max(100), size: z.number().int().nonnegative(), draftKey: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();
const itemRead = session.extend({ itemId: id, revision: z.number().int().nonnegative(), offset: z.number().int().nonnegative() });
const attachments = z.array(attachmentSchema).optional();
const delivery = z.enum(["queue", "steer"]).optional();
const response = z.union([
  z.object({ choice: id }).strict(),
  z.object({ answers: z.record(id, z.array(z.string())), attachments }).strict(),
  z.object({ form: z.record(id, z.union([z.string(), z.number().finite(), z.boolean(), z.array(z.string())])), scope: z.enum(["session", "always"]).optional() }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);

export const requestEnvelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number().int()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
}).strict();

export const methods = {
  hello: z.object({ version: z.number().int(), token: z.string().max(128) }).strict(),
  "providers.list": empty,
  "provider.usage.watch": z.object({ provider: id, enabled: z.boolean() }).strict(),
  "provider.details": z.object({ provider: id, cwd: z.string().min(1).max(32768).optional() }).strict(),
  "session.telemetry.watch": session.extend({ enabled: z.boolean() }),
  "session.background.stop": session.extend({ workId: id }),
  "connections.open": z.union([session, z.object({ provider: id, cwd }).strict()]),
  "connections.read": z.object({ handle: id, refresh: z.boolean().optional() }).strict(),
  "connections.action": z.object({ handle: id, connectionId: id, action: z.enum(["reconnect", "signIn"]) }).strict(),
  "connections.close": z.object({ handle: id }).strict(),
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
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  "session.file.url": session.extend({ itemId: id, source: id, preview: z.boolean().optional() }),
  "session.item.read": itemRead,
  "session.item.text": itemRead,
  "attachment.url": z.object({ sessionId: id.optional(), file: attachmentSchema }).strict(),
  "attachment.stage": z.object({ path: cwd }).strict(),
  "attachment.upload.abort": z.object({ uploadId: id }).strict(),
  "attachment.upload": z.object({
    uploadId: id, name: z.string().min(1), mimeType: z.string().max(100),
    size: z.number().int().nonnegative(),
    offset: z.number().int().min(0), data: z.string().max(174764).regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }).strict(),
  "session.send": session.extend({
    clientMessageId: id, text: z.string(), literal: z.literal(true).optional(), attachments, delivery, expectedTurnId: id.optional(),
  }).refine(value => value.text.length > 0 || !!value.attachments?.length, "Provide a message or attachment")
    .refine(value => (value.delivery === "steer") === (value.expectedTurnId !== undefined), "Steering requires the expected foreground turn ID"),
  "session.command": session.extend({
    clientMessageId: id, commandId: id, text: z.string(), attachments, delivery: z.literal("queue").optional(),
  }),
  "session.queue.remove": session.extend({ clientMessageId: id }),
  "session.queue.start": session,
  "session.queue.withdraw": session.extend({ clientMessageId: id, withdrawalId: id }),
  "session.queue.steer": session.extend({ clientMessageId: id, expectedTurnId: id }),
  "session.interrupt": session.extend({ turnId: id }),
  "session.respond": session.extend({ requestId: id, response }),
  "session.close": session,
  "session.reopen": session,
} as const;

export type MethodParameters<Method extends keyof typeof methods> = z.input<(typeof methods)[Method]>;

export type Attachment = z.infer<typeof attachmentSchema>;
export type Delivery = "queue" | "steer";
