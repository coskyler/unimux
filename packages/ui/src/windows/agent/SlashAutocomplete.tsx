import type { ProviderCommand } from "@unimux/agent-protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAgentClient } from "../../agentClient/context";

type AppCommand = { id: "login" | "help" | "resume" | "folder"; name: string; description: string };
export type SlashCommand =
  | (AppCommand & { source: "app"; argumentHint?: undefined })
  | (ProviderCommand & { source: "provider" });

const APP_COMMANDS: readonly (SlashCommand & { source: "app" })[] = [
  { source: "app", id: "help", name: "help", description: "Show available slash commands." },
  { source: "app", id: "resume", name: "resume", description: "Open a saved conversation." },
  { source: "app", id: "folder", name: "folder", description: "Choose the working folder for this chat." },
  { source: "app", id: "login", name: "login", description: "Sign in to the selected provider." },
];
const RESERVED_NAMES = new Set<string>(APP_COMMANDS.map(({ name }) => name));

export function parseSlash(text: string) {
  const match = /^\/([a-z\d_:-]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!match || (!match[1] && text !== "/")) return;
  return { name: match[1]!.toLowerCase(), args: match[2]?.trim() ?? "", picking: match[2] === undefined };
}

export function useSlashCommands({ provider, sessionId, cwd, canSignIn, enabled }: {
  provider?: string;
  sessionId?: string;
  cwd?: string;
  canSignIn: boolean;
  enabled: boolean;
}) {
  const client = useAgentClient();
  const scope = sessionId && provider ? `session:${sessionId}` : provider && cwd ? JSON.stringify([provider, cwd]) : undefined;
  const [catalog, setCatalog] = useState<{ scope: string; commands: ProviderCommand[]; unavailable?: true }>();
  useEffect(() => {
    if (!enabled || !scope || !provider) return;
    const params = sessionId ? { sessionId } : cwd ? { provider, cwd } : undefined;
    if (!params) return;
    let current = true;
    void client.commands(params).then((commands) => {
      if (current) setCatalog({ scope, commands });
    }, () => {
      if (current) setCatalog({ scope, commands: [], unavailable: true });
    });
    return () => { current = false; };
  }, [client, cwd, enabled, provider, scope, sessionId]);

  const result = catalog?.scope === scope ? catalog : undefined;
  const app = APP_COMMANDS.filter(({ id }) => (id !== "login" || canSignIn) && (id !== "folder" || !sessionId));
  const native: SlashCommand[] = (result?.commands ?? [])
    .filter((command) => sessionId || !command.requiresSession)
    .map((command) => ({ ...command, name: RESERVED_NAMES.has(command.name.toLowerCase()) ? `provider:${command.name}` : command.name, source: "provider" }));
  return { commands: [...app, ...native], loading: enabled && !!scope && !result, unavailable: !!result?.unavailable };
}

export function SlashAutocomplete({ id, options, active, provider, empty, onSelect }: {
  id: string;
  options: SlashCommand[];
  active?: number;
  provider: string;
  empty: string;
  onSelect(command: SlashCommand): void;
}) {
  const selected = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <div className="popup-surface agent-slash-popup scroll-y scroll-isolated" onMouseDown={(event) => event.preventDefault()}>
      <ul id={id} role="listbox" aria-label="Slash commands">
        {options.map((command, index) => (
          <li key={`${command.source}:${command.id}`} id={`${id}-${index}`} role="option"
            aria-selected={index === active} ref={index === active ? selected : undefined}
            onClick={() => onSelect(command)}>
            <span className="agent-slash-line">
              <span className="agent-slash-name">/{command.name}{command.argumentHint && <small> {command.argumentHint}</small>}</span>
              <small>{command.source === "app" ? "Unimux" : provider}</small>
            </span>
            {command.description && <span className="agent-slash-description">{command.description}</span>}
          </li>
        ))}
      </ul>
      {!options.length && <p role="status">{empty}</p>}
    </div>
  );
}
