import { isMac } from "../keyboard";
import type { DesktopHost } from "../workspaceHost";
import bindings from "./bindings.json";

export type ShortcutCommand = keyof typeof bindings;
type Actions = Record<ShortcutCommand, () => void>;

export function shortcutLabel(command: ShortcutCommand) {
  const binding = bindings[command].binding;
  return isMac ? binding.replace("CmdOrCtrl+", "⌘").replace("Shift+", "⇧").replace("Alt+", "⌥") : binding.replace("CmdOrCtrl", "Ctrl");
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
      const parts = bindings[command].binding.split("+");
      const key = parts.pop();
      const primary = parts.includes("CmdOrCtrl");
      if (event.key.toUpperCase() !== key || event.metaKey !== (isMac && primary) || event.ctrlKey !== (!isMac && primary) ||
        event.shiftKey !== parts.includes("Shift") || event.altKey !== parts.includes("Alt")) continue;
      event.preventDefault();
      if (!event.repeat) actions[command]();
      return;
    }
  }
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}
