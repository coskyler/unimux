import { createContext, useContext } from "react";
import type { OpenWindow } from "./configuration";

export interface WindowApi {
  open: OpenWindow;
  /** Mark the target window unread. The optional lifetime withdraws a notice
   * when the underlying condition ends, without affecting other notices. */
  requestAttention(windowId: string, lifetime?: AbortSignal): void;
}

export const EmbeddedContentPress = createContext<(() => void) | undefined>(undefined);

export const WindowApiContext = createContext<WindowApi | null>(null);

export function useWindowApi(): WindowApi {
  const api = useContext(WindowApiContext);
  if (!api) throw new Error("The app window API is missing");
  return api;
}
