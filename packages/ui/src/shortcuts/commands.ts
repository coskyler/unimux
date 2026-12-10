import { isMac } from "../keyboard";
import type { DesktopShell } from "../desktopShell";
import bindings from "./bindings.json" with { type: "json" };

export type ShortcutCommand = keyof typeof bindings;
type Actions = Partial<Record<ShortcutCommand, (key?: string) => void>>;

export function bindingLabel(binding: string) {
  const keys = binding.replace("ArrowLeft", "←").replace("ArrowRight", "→").replace("ArrowUp", "↑").replace("ArrowDown", "↓");
  return isMac ? keys.replace("CmdOrCtrl+", "⌘").replace("Ctrl+", "⌃").replace("Shift+", "⇧").replace("Alt+", "⌥") : keys.replace("CmdOrCtrl", "Ctrl");
}

type ShortcutEvent = Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "getModifierState">;

function shortcutKey(event: ShortcutEvent) {
  return /^Digit[0-9]$/.test(event.code) ? event.code.slice(-1) : event.key;
}

export function matchesShortcut(event: ShortcutEvent, binding: string) {
  if (!isMac && event.altKey && event.getModifierState("AltGraph")) return false;
  const parts = binding.split("+");
  const key = parts.pop()!;
  const primary = parts.includes("CmdOrCtrl");
  // Option can change the printed bracket character even with Command held.
  const bracketCode = key === "[" ? "BracketLeft" : key === "]" ? "BracketRight" : undefined;
  const keyMatches = key === "1–9" ? /^[1-9]$/.test(shortcutKey(event)) :
    event.key.toLowerCase() === key.toLowerCase() || (bracketCode !== undefined && event.code === bracketCode);
  return keyMatches && event.metaKey === (isMac && primary) &&
    event.ctrlKey === (parts.includes("Ctrl") || (!isMac && primary)) &&
    event.shiftKey === parts.includes("Shift") && event.altKey === parts.includes("Alt");
}

function dispatchShortcut(event: KeyboardEvent, actions: Actions, enabled?: () => boolean) {
  if (event.defaultPrevented || event.isComposing) return false;
  for (const command of Object.keys(actions) as ShortcutCommand[]) {
    const run = actions[command];
    if (!run || !matchesShortcut(event, bindings[command].binding)) continue;
    if (enabled && !enabled()) return false;
    event.preventDefault();
    if (!event.repeat) run(shortcutKey(event));
    return true;
  }
  return false;
}

interface ShortcutOptions {
  host?: Pick<DesktopShell, "listen">;
  capture?: boolean;
  enabled?: () => boolean;
}

export function bindShortcuts(actions: Actions, { host, capture = false, enabled }: ShortcutOptions = {}) {
  let disposed = false;
  const subscription = host?.listen("desktop-shortcut", command => {
    if (!disposed && (!enabled || enabled())) actions[command]?.();
  });
  const keys = { ...actions };
  if (host) {
    for (const command of Object.keys(keys) as ShortcutCommand[]) {
      if (bindings[command].menu) delete keys[command];
    }
  }
  function onKeyDown(event: KeyboardEvent) {
    if (dispatchShortcut(event, keys, enabled) && capture) event.stopPropagation();
  }
  window.addEventListener("keydown", onKeyDown, capture);
  const cleanup = subscription?.catch(error => { console.error("Could not register window shortcuts", error); });
  return () => {
    disposed = true;
    window.removeEventListener("keydown", onKeyDown, capture);
    void cleanup?.then(stop => stop?.());
  };
}
