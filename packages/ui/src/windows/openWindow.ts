import { createContext, useContext } from "react";
import type { OpenWindow } from "./configuration";

export const OpenWindowContext = createContext<OpenWindow | null>(null);

export function useOpenWindow(): OpenWindow {
  const open = useContext(OpenWindowContext);
  if (!open) throw new Error("The app window opener is missing");
  return open;
}
