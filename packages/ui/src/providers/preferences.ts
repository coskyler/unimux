import { modelOptions, optionSelectionsSchema, validOption, type ChatSettings, type ProviderModel, type OptionSelections } from "@unimux/daemon-protocol";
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

type CatalogModel = ProviderModel & { provider: string };
const preferenceKey = (provider: string, model?: string) =>
  "unimux.composer." + JSON.stringify([provider, model]);

function readOptions(key: string): OptionSelections {
  try { return optionSelectionsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "{}")); }
  catch { return {}; }
}

export function rememberedModel(provider: string) {
  return localStorage.getItem("unimux.model." + provider) ?? undefined;
}

export function optionsForModel(next: CatalogModel, current?: CatalogModel, options: OptionSelections = {}) {
  const shared = readOptions(preferenceKey(next.provider));
  const specific = readOptions(preferenceKey(next.provider, next.id));
  const same = current?.provider === next.provider;
  const preferred: OptionSelections = same ? {...options} : {};
  for (const option of next.options) {
    const global = option.role === "permissions" || option.role === "mode";
    const remembered = (global ? shared : specific)[option.id];
    const source = same && current?.options.find(o => o.id === option.id);
    // A restricted model can show its default without replacing the provider choice.
    if (same && (current?.id === next.id || (global && source && validOption(source, remembered)))) continue;
    if (validOption(option, remembered)) preferred[option.id] = remembered;
  }
  return modelOptions(next, preferred);
}

export function rememberModel(model: CatalogModel, options: OptionSelections, explicit?: OptionSelections) {
  const shared = readOptions(preferenceKey(model.provider));
  const specific: OptionSelections = {};
  for (const option of model.options) {
    const value = options[option.id];
    if (!validOption(option, value)) continue;
    if (option.role === "permissions" || option.role === "mode") {
      if (Object.hasOwn(explicit ?? {}, option.id) || !Object.hasOwn(shared, option.id)) shared[option.id] = value;
    } else specific[option.id] = value;
  }
  localStorage.setItem("unimux.model." + model.provider, model.id);
  localStorage.setItem(preferenceKey(model.provider), JSON.stringify(shared));
  localStorage.setItem(preferenceKey(model.provider, model.id), JSON.stringify(specific));
}
