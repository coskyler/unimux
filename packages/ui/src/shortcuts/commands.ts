import { isMac } from "../keyboard";
import type { DesktopHost } from "../workspaceHost";
import bindings from "./bindings.json" with { type: "json" };

export type ShortcutCommand = keyof typeof bindings;
type Actions = Record<ShortcutCommand, () => void>;

export function shortcutLabel(command: ShortcutCommand) {
  return bindingLabel(bindings[command].binding);
}

export function bindingLabel(binding: string) {
  return isMac ? binding.replace("CmdOrCtrl+", "⌘").replace("Ctrl+", "⌃").replace("Shift+", "⇧").replace("Alt+", "⌥") : binding.replace("CmdOrCtrl", "Ctrl");
}

export function matchesShortcut(event: KeyboardEvent, binding: string) {
  const parts = binding.split("+");
  const key = parts.pop()!;
  const primary = parts.includes("CmdOrCtrl");
  return event.key.toLowerCase() === key.toLowerCase() && event.metaKey === (isMac && primary) &&
    event.ctrlKey === (parts.includes("Ctrl") || (!isMac && primary)) &&
    event.shiftKey === parts.includes("Shift") && event.altKey === parts.includes("Alt");
}

export function bindShortcuts(actions: Actions, host?: DesktopHost) {
  if (host) {
    let disposed = false;
    const subscription = host.listen("desktop-shortcut", command => {
      if (!disposed && Object.hasOwn(actions, command)) actions[command]();
    });
    const cleanup = subscription.catch(error => { console.error("Could not register window shortcuts", error); });
    return () => { disposed = true; void cleanup.then(stop => stop?.()); };
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    for (const command of Object.keys(actions) as ShortcutCommand[]) {
      if (!matchesShortcut(event, bindings[command].binding)) continue;
      event.preventDefault();
      if (!event.repeat) actions[command]();
      return;
    }
  }
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}
