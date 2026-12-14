import type { AppCommand, CommandDescriptor, ProviderCommand } from "@unimux/daemon-protocol";

export type LocalCommand = AppCommand | (CommandDescriptor & {
  kind: "action"; action: "option"; optionId: string;
});

export type SlashCommand = (LocalCommand | ProviderCommand) & {
  key: string;
  invocation: string;
  /** Other valid spellings, distinct from names used only for search. */
  spellings: string[];
};

export type DraftIntent = { scope: string; name: string } & ({ key: string } | { literal: true });
export function commandScope(provider: string | undefined, cwd: string | undefined) {
  return provider && cwd ? JSON.stringify([provider, cwd]) : undefined;
}
export function providerCommandKey(id: string) { return `provider:${id}`; }
export function commandKey(command: LocalCommand | ProviderCommand) {
  return command.kind === "action" ? `action:${command.id}` : providerCommandKey(command.id);
}

const APP_COMMANDS: readonly AppCommand[] = [
  { kind: "action", id: "app:help", name: "help", action: "help", description: "Show available slash commands." },
  { kind: "action", id: "app:resume", name: "resume", action: "resume", description: "Open a saved conversation." },
  { kind: "action", id: "app:folder", name: "folder", action: "folder", description: "Choose the working folder for this chat." },
];

const normalize = (name: string) => name.toLowerCase();
const priority = { action: 0, native: 1, skill: 2 } as const;

/** Reserve real names before generating aliases; a generated name must never
 * shadow an actual command (including one already containing a namespace). */
export function resolveCommands(actions: readonly LocalCommand[], native: readonly ProviderCommand[]): SlashCommand[] {
  const entries = new Map<string, SlashCommand>();
  for (const command of [...APP_COMMANDS, ...actions, ...native]) {
    const key = commandKey(command);
    if (!entries.has(key)) entries.set(key, { ...command, key, invocation: command.name, spellings: [] });
  }
  const ordered = [...entries.values()].sort((a, b) => priority[a.kind] - priority[b.kind] ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const claimed = new Map<string, SlashCommand>();
  for (const command of ordered) {
    const name = normalize(command.name);
    if (!claimed.has(name)) claimed.set(name, command);
  }
  for (const command of ordered) {
    if (claimed.get(normalize(command.name)) === command) continue;
    const prefix = command.kind === "skill" ? "skill" : command.kind === "native" ? "provider" : "app";
    const base = `${prefix}:${command.name}`;
    let invocation = base;
    for (let suffix = 2; claimed.has(normalize(invocation)); suffix++) invocation = `${base}:${suffix}`;
    command.invocation = invocation;
    claimed.set(normalize(invocation), command);
  }
  // Provider aliases may be used only if they don't shadow a primary spelling.
  for (const command of ordered) {
    command.spellings.push(normalize(command.invocation));
    for (const alias of command.aliases ?? []) {
      const name = normalize(alias);
      if (claimed.has(name)) continue;
      claimed.set(name, command);
      command.spellings.push(name);
    }
  }
  return [...entries.values()];
}

export function commandAvailable(command: SlashCommand, sessionId: string | undefined, canSignIn: boolean) {
  if (command.requiresSession && !sessionId) return false;
  if (command.kind !== "action") return true;
  if (command.action === "folder") return !sessionId;
  if (command.action === "login") return canSignIn;
  return true;
}

/** Like T3 and Paseo, search original names as well as executable spellings. */
export function searchCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const needle = normalize(query);
  if (!needle) return [...commands];
  return commands.flatMap(command => {
    const names = [command.invocation, command.name, ...(command.aliases ?? [])].map(normalize);
    const rank = names.includes(needle) ? 0 : names.some(name => name.startsWith(needle)) ? 1 :
      names.some(name => name.includes(needle)) ? 2 : undefined;
    return rank === undefined ? [] : [{ command, rank }];
  }).sort((a, b) => a.rank - b.rank).map(({ command }) => command);
}

export function lookupCommand(commands: readonly SlashCommand[], name: string | undefined) {
  return name ? commands.find(command => command.spellings.includes(normalize(name))) : undefined;
}
