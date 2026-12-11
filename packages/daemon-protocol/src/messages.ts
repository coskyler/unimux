import { desktopMethods } from "./desktop.js";
import { z } from "zod";
import { gitMethods } from "./git/source.js";
import { agentMethods } from "./agent/methods.js";

export const requestEnvelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number().int()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
}).strict();

export const hello = z.object({ version: z.number().int(), token: z.string().max(128) }).strict();
export const cliHelp = z.strictObject({ sessionId: z.string().min(1).optional(), prefix: z.string().optional() });
export const methods = { hello, "cli.help": cliHelp, ...agentMethods, ...gitMethods, ...desktopMethods };

export type MethodParameters<Method extends keyof typeof methods> = z.input<(typeof methods)[Method]>;
