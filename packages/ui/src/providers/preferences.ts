import { LOCAL_HOST, modelOptions, optionSelectionsSchema, validOption, type ChatSettings, type ProviderModel, type OptionSelections } from "@unimux/daemon-protocol";
function key(hostId: string, name: string) {
  return hostId === LOCAL_HOST ? "unimux." + name : "unimux.host." + hostId + "." + name;
}

type AgentConfiguration = ChatSettings & { loginId: string; cwd: string };

export function lastAgentConfiguration(hostId: string): (ChatSettings & { cwd: string; loginId?: string }) | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key(hostId, "lastAgentConfiguration")) ?? "null");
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

export function reusableOptions(model: ProviderModel | undefined, options?: OptionSelections): OptionSelections {
  return Object.fromEntries((model?.options ?? []).flatMap(option => {
    const value = options?.[option.id];
    return !option.sessionOnly && validOption(option, value) ? [[option.id, value]] : [];
  }));
}

export function rememberAgentConfiguration(hostId: string, session: AgentConfiguration, selected: ProviderModel | undefined) {
  const { loginId, cwd, model } = session;
  const options = reusableOptions(selected, session.options);
  localStorage.setItem(key(hostId, "lastAgentConfiguration"), JSON.stringify({ loginId, cwd, model, options }));
}

type CatalogModel = ProviderModel & { loginId: string };
const preferenceKey = (hostId: string, loginId: string, model?: string) =>
  key(hostId, "composer." + JSON.stringify([loginId, model]));

function readOptions(key: string): OptionSelections {
  try { return optionSelectionsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "{}")); }
  catch { return {}; }
}

export function rememberedModel(hostId: string, loginId: string) {
  return localStorage.getItem(key(hostId, "model." + loginId)) ?? undefined;
}

export function optionsForModel(hostId: string, next: CatalogModel, current?: CatalogModel, options: OptionSelections = {}) {
  const shared = readOptions(preferenceKey(hostId, next.loginId));
  const specific = readOptions(preferenceKey(hostId, next.loginId, next.id));
  const same = current?.loginId === next.loginId;
  const preferred: OptionSelections = same ? {...options} : {};
  for (const option of next.options) {
    if (option.sessionOnly) continue;
    const global = option.role === "permissions" || option.role === "mode";
    const remembered = (global ? shared : specific)[option.id];
    const source = same && current?.options.find(o => o.id === option.id);
    // A restricted model can show its default without replacing the provider choice.
    if (same && (current?.id === next.id || (global && source && validOption(source, remembered)))) continue;
    if (validOption(option, remembered)) preferred[option.id] = remembered;
  }
  return modelOptions(next, preferred);
}

export function rememberModel(hostId: string, model: CatalogModel, options: OptionSelections, explicit?: OptionSelections) {
  const shared = readOptions(preferenceKey(hostId, model.loginId));
  const specific: OptionSelections = {};
  for (const option of model.options) {
    if (option.sessionOnly) { delete shared[option.id]; continue; }
    const value = options[option.id];
    if (!validOption(option, value)) continue;
    if (option.role === "permissions" || option.role === "mode") {
      if (Object.hasOwn(explicit ?? {}, option.id) || !Object.hasOwn(shared, option.id)) shared[option.id] = value;
    } else specific[option.id] = value;
  }
  localStorage.setItem(key(hostId, "model." + model.loginId), model.id);
  localStorage.setItem(preferenceKey(hostId, model.loginId), JSON.stringify(shared));
  localStorage.setItem(preferenceKey(hostId, model.loginId, model.id), JSON.stringify(specific));
}
