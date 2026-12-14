import type { ProviderCommand } from "@unimux/daemon-protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAgentClient } from "../../agentClient/context";
import { commandAvailable, resolveCommands, type LocalCommand, type SlashCommand } from "./commandCatalog";

export function useSlashCommands({ provider, sessionId, cwd, canSignIn, actions, enabled }: {
  provider?: string;
  sessionId?: string;
  cwd?: string;
  canSignIn: boolean;
  actions?: readonly LocalCommand[];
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
  const resolved = useMemo(() => resolveCommands(actions ?? [], result?.commands ?? []), [actions, result?.commands]);
  const commands = useMemo(() => resolved.filter(command => commandAvailable(command, sessionId, canSignIn)), [resolved, sessionId, canSignIn]);
  return { commands, loading: enabled && !!scope && !result, unavailable: !!result?.unavailable };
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
          <li key={command.key} id={`${id}-${index}`} role="option"
            aria-selected={index === active} ref={index === active ? selected : undefined}
            onClick={() => onSelect(command)}>
            <span className="agent-slash-line">
              <span className="agent-slash-name">/{command.invocation}{command.argumentHint && <small> {command.argumentHint}</small>}</span>
              <small>{command.kind === "action" ? "Unimux" : command.kind === "skill" ? `${provider} · Skill` : provider}</small>
            </span>
            {command.description && <span className="agent-slash-description">{command.description}</span>}
          </li>
        ))}
      </ul>
      {!options.length && <p role="status">{empty}</p>}
    </div>
  );
}
