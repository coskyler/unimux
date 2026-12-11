import type { ShortcutCommand } from "./shortcuts/commands";
import type { NoticeRecord } from "./windows/attentionLedger";

interface DesktopEvents {
  "desktop-update-ready": string;
  "desktop-attention-changed": NoticeRecord;
  "desktop-shortcut": ShortcutCommand;
  "desktop-catalog-changed": null;
  "desktop-close-requested": null;
  "desktop-quit-requested": number;
  "desktop-quit-cancelled": string;
  "desktop-activated": null;
}

interface TauriBridge {
  core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(name: string, handler: (event: { payload: T }) => void, options: { target: string }): Promise<() => void> };
  window: { getCurrentWindow(): { label: string; close(): Promise<void> } };
}

export function getDesktopShell() {
  const bridge = (window as Window & { __TAURI__?: TauriBridge }).__TAURI__;
  if (!bridge?.core || !bridge.event) return;
  const { invoke } = bridge.core;
  const target = bridge.window.getCurrentWindow().label;
  return {
    label: target,
    invoke,
    close: () => bridge.window.getCurrentWindow().close(),
    quit: () => invoke<void>("desktop_quit"),
    listen<K extends keyof DesktopEvents>(event: K, handler: (payload: DesktopEvents[K]) => void) {
      return bridge.event.listen<DesktopEvents[K]>(event, ({ payload }) => handler(payload), { target });
    },
  };
}

export type DesktopShell = NonNullable<ReturnType<typeof getDesktopShell>>;
