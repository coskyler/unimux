import type { DockviewApi } from "dockview-react";
import { clearTextSelection } from "../selection";

export interface NativeWindowFocus {
  isFocused(): Promise<boolean>;
  onFocusChanged(listener: (event: { payload: boolean }) => void): Promise<() => void>;
}

export class WorkspaceFocus {
  private focused = document.hasFocus();
  private listeners = new Set<() => void>();

  constructor(private currentBoard: () => DockviewApi | undefined) {}

  isWindowFocused = () => this.focused;
  getActiveTabId = () => this.focused ? this.currentBoard()?.activePanel?.id : undefined;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  changed = () => { for (const listener of this.listeners) listener(); };

  observeWindow(nativeWindow?: NativeWindowFocus) {
    let disposed = false;
    let stopNative: (() => void) | undefined;
    const update = (value: boolean) => {
      if (disposed || this.focused === value) return;
      if (!value) clearTextSelection(document.documentElement);
      this.focused = value;
      this.changed();
    };
    let blurTimer: ReturnType<typeof setTimeout>;
    const focus = () => { clearTimeout(blurTimer); update(true); };
    const blur = () => {
      // Entering a child browsing context blurs the outer window too.
      blurTimer = setTimeout(() => update(document.activeElement instanceof HTMLIFrameElement && document.hasFocus()), 0);
    };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    function stopBrowser() {
      clearTimeout(blurTimer);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
    }
    update(document.hasFocus());
    if (nativeWindow?.onFocusChanged) {
      let receivedEvent = false;
      void nativeWindow.onFocusChanged(({ payload }) => {
        receivedEvent = true;
        update(payload);
      }).then(async unlisten => {
        if (disposed) return unlisten();
        stopNative = unlisten;
        stopBrowser();
        const initial = await nativeWindow.isFocused();
        // A focus event received during startup is newer than the initial query.
        if (!receivedEvent) update(initial);
      }).catch(error => console.warn("Could not initialize native window focus", error));
    }
    return () => { disposed = true; stopBrowser(); stopNative?.(); };
  }
}
