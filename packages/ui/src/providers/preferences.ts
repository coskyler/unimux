import { modelOptions, optionSelectionsSchema, validOption, type ChatSettings, type ProviderModel, type OptionSelections } from "@unimux/daemon-protocol";
const LAST = "unimux.lastAgentConfiguration";

type AgentConfiguration = ChatSettings & { loginId: string; cwd: string };

export function lastAgentConfiguration(): (ChatSettings & { cwd: string; loginId?: string }) | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(LAST) ?? "null");
    if (!value || typeof value.loginId !== "string" || !value.loginId ||
        typeof value.cwd !== "string" || !value.cwd || value.cwd.length > 32768 ||
        (value.model !== undefined && typeof value.model !== "string")) return;
    const options = optionSelectionsSchema.optional().safeParse(value.options);
    if (options.success) return {
      loginId: value.loginId, cwd: value.cwd, ...(value.model && { model: value.model }),
      ...(options.data && { options: options.data }),
    };
  } catch {}
}

export function rememberAgentConfiguration({ loginId, cwd, model, options }: AgentConfiguration) {
  localStorage.setItem(LAST, JSON.stringify({ loginId, cwd, model, options }));
}

type CatalogModel = ProviderModel & { loginId: string };
const preferenceKey = (loginId: string, model?: string) =>
  "unimux.composer." + JSON.stringify([loginId, model]);

function readOptions(key: string): OptionSelections {
  try { return optionSelectionsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "{}")); }
  catch { return {}; }
}

export function rememberedModel(loginId: string) {
  return localStorage.getItem("unimux.model." + loginId) ?? undefined;
}

export function optionsForModel(next: CatalogModel, current?: CatalogModel, options: OptionSelections = {}) {
  const shared = readOptions(preferenceKey(next.loginId));
  const specific = readOptions(preferenceKey(next.loginId, next.id));
  const same = current?.loginId === next.loginId;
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
  const shared = readOptions(preferenceKey(model.loginId));
  const specific: OptionSelections = {};
  for (const option of model.options) {
    const value = options[option.id];
    if (!validOption(option, value)) continue;
    if (option.role === "permissions" || option.role === "mode") {
      if (Object.hasOwn(explicit ?? {}, option.id) || !Object.hasOwn(shared, option.id)) shared[option.id] = value;
    } else specific[option.id] = value;
  }
  localStorage.setItem("unimux.model." + model.loginId, model.id);
  localStorage.setItem(preferenceKey(model.loginId), JSON.stringify(shared));
  localStorage.setItem(preferenceKey(model.loginId, model.id), JSON.stringify(specific));
}
