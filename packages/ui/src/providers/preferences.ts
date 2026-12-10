import { optionSelectionsSchema, type ChatSettings } from "@unimux/daemon-protocol";
import { useSyncExternalStore } from "react";
import { builtInProviders } from "./icons";

const SELECTED = "unimux.selectedProviders";
const LAST = "unimux.lastAgentConfiguration";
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

function selectedProviders(raw: string | null): string[] | undefined {
  try {
    const stored: unknown = JSON.parse(raw ?? "null");
    if (Array.isArray(stored)) return stored.filter((id): id is string => typeof id === "string");
  } catch {}
}

export function useSelectedProviders(defaults = DEFAULT_PROVIDERS) {
  const raw = useSyncExternalStore(subscribe, () => localStorage.getItem(SELECTED));
  return selectedProviders(raw) ?? defaults;
}

export function toggleProvider(id: string, defaults = DEFAULT_PROVIDERS) {
  const selected = selectedProviders(localStorage.getItem(SELECTED)) ?? defaults;
  write(SELECTED, selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id]);
}

type AgentConfiguration = ChatSettings & { provider: string; cwd: string };

export function lastAgentConfiguration(): (ChatSettings & { cwd: string; provider?: string }) | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(LAST) ?? "null");
    if (!value || typeof value.provider !== "string" || !value.provider ||
        typeof value.cwd !== "string" || !value.cwd || value.cwd.length > 32768 ||
        (value.model !== undefined && typeof value.model !== "string")) return;
    const enabled = selectedProviders(localStorage.getItem(SELECTED));
    if (enabled && !enabled.includes(value.provider)) return { cwd: value.cwd };
    const options = optionSelectionsSchema.optional().safeParse(value.options);
    if (options.success) return {
      provider: value.provider, cwd: value.cwd, ...(value.model && { model: value.model }),
      ...(options.data && { options: options.data }),
    };
  } catch {}
}

export function rememberAgentConfiguration({ provider, cwd, model, options }: AgentConfiguration) {
  write(LAST, { provider, cwd, model, options });
}
