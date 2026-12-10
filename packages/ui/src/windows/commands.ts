import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { isTextField } from "../keyboard";
import { matchesShortcut } from "../shortcuts/commands";

type Action = { run(): void; when?(): boolean };
type RegisteredCommand = Action & { binding: string; editor?: RefObject<HTMLElement | null> };
export const WindowCommandsContext = createContext<Map<string, RegisteredCommand> | null>(null);

export function useWindowCommandScope(host: RefObject<HTMLElement | null>, active: boolean) {
  const commands = useRef(new Map<string, RegisteredCommand>()).current;
  useLayoutEffect(() => {
    if (!active) return;
    function keyDown(event: KeyboardEvent) {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || !(target instanceof HTMLElement) ||
          target.closest('dialog, [role="dialog"], [role="menu"], [inert]')) return;
      const panel = host.current?.closest('[role="tabpanel"]');
      const selectedTab = target.matches('[role="tab"][aria-selected="true"]') && target.getAttribute("aria-controls") === panel?.id;
      if (!host.current?.contains(target) && target !== document.body && !selectedTab) return;
      if (event.key === "Enter" && target.closest('button, a, summary, [role="button"]')) return;
      for (const command of commands.values()) {
        if (!matchesShortcut(event, command.binding) || (isTextField(target) && target !== command.editor?.current) ||
            (command.when && !command.when())) continue;
        event.preventDefault();
        if (!event.repeat) command.run();
        return;
      }
    }
    document.addEventListener("keydown", keyDown);
    return () => document.removeEventListener("keydown", keyDown);
  }, [commands, host, active]);
  return commands;
}

export function useWindowCommands<K extends string>(bindings: Record<K, string>, actions: Record<K, Action>, editor?: RefObject<HTMLElement | null>) {
  const commands = useContext(WindowCommandsContext);
  useLayoutEffect(() => {
    if (!commands) return;
    const ids = Object.keys(bindings) as K[];
    for (const id of ids) {
      if (commands.has(id)) throw new Error(`Duplicate window command: ${id}`);
    }
    for (const id of ids) commands.set(id, { ...actions[id], binding: bindings[id], editor });
    return () => { for (const id of ids) commands.delete(id); };
  }, [commands, bindings, actions, editor]);
}
