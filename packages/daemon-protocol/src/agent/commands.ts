export interface CommandDescriptor {
  id: string;
  name: string;
  description: string;
  aliases?: readonly string[];
  argumentHint?: string;
  requiresSession?: boolean;
}

/** The ID is adapter-owned; the invocation spelling is allocated by the client. */
export interface ProviderCommand extends CommandDescriptor {
  kind: "native" | "skill";
}

export type AppCommandAction = "help" | "resume" | "folder" | "login" | "freshChat" | "model" | "connections";
export interface AppCommand extends CommandDescriptor {
  kind: "action";
  action: AppCommandAction;
}

export function parseSlash(text: string) {
  const match = /^\/([a-z\d_:-]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || (!match[1] && text !== "/")) return;
  return { name: match[1]!.toLowerCase(), args: match[2]?.trim() ?? "", picking: match[2] === undefined };
}
