import { useSyncExternalStore } from "react";
import { builtInProviders } from "./icons";

const SELECTED = "unimux.selectedProviders";
const LAST = "unimux.lastModel";
const DEFAULT_PROVIDERS = builtInProviders.map(p => p.id);

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  window.addEventListener("providerpreferences", listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener("providerpreferences", listener);
  };
}

function write(key: string, value: unknown) {
  localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new Event("providerpreferences"));
}

function usePreference(key: string): unknown {
  const raw = useSyncExternalStore(subscribe, () => localStorage.getItem(key));
  try { return raw && JSON.parse(raw); } catch { return null; }
}

export function useSelectedProviders(defaults = DEFAULT_PROVIDERS) {
  const value = usePreference(SELECTED);
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : defaults;
}

export function toggleProvider(id: string, defaults = DEFAULT_PROVIDERS) {
  let selected = defaults;
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SELECTED) ?? "null");
    if (Array.isArray(stored)) selected = stored;
  } catch {}
  write(SELECTED, selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id]);
}

export function useLastModel() {
  const value = usePreference(LAST);
  return value && typeof value === "object" && "provider" in value && typeof value.provider === "string" &&
    "model" in value && typeof value.model === "string" ? {
      provider: value.provider, model: value.model, effort: "effort" in value && typeof value.effort === "string" ? value.effort : undefined,
    } : undefined;
}
export function rememberModel(provider: string, model: string, effort?: string) {
  write(LAST, { provider, model, effort });
}
