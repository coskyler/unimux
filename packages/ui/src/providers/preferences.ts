import { LOCAL_HOST, modelOptions, optionSelectionsSchema, validOption, type ChatSettings, type ProviderModel, type OptionSelections } from "@unimux/daemon-protocol";
function key(hostId: string, name: string) {
  return hostId === LOCAL_HOST ? "unimux." + name : "unimux.host." + hostId + "." + name;
}

type AgentConfiguration = ChatSettings & { loginId: string; cwd: string };

// The draft and prompt receipt have their own durable checkpoint. Remembering
// a default for the next chat must never change the outcome of this send.
function remember(key: string, value: string) {
  try { localStorage.setItem(key, value); }
  catch { /* Preferences are optional. */ }
}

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
    return option.preferenceScope !== "session" && validOption(option, value) ? [[option.id, value]] : [];
  }));
}

export function rememberAgentConfiguration(hostId: string, session: AgentConfiguration, selected: ProviderModel | undefined) {
  const { loginId, cwd, model } = session;
  const options = reusableOptions(selected, session.options);
  remember(key(hostId, "lastAgentConfiguration"), JSON.stringify({ loginId, cwd, model, options }));
}

type CatalogModel = ProviderModel & { loginId: string };
type DraftSettings = ChatSettings & { loginId?: string; optionsInherited?: boolean };

export function optionsForDraft(hostId: string, model: CatalogModel | undefined, draft: DraftSettings): OptionSelections {
  if (!model) return {};
  if (draft.loginId !== model.loginId) return optionsForModel(hostId, model);
  if (draft.model && draft.model !== model.id && draft.model !== model.resolvedModel) {
    // A replacement for a retired model can only inherit login-wide choices.
    const next = optionsForModel(hostId, model);
    for (const option of model.options) {
      const value = draft.options?.[option.id];
      if (option.preferenceScope === "login" && validOption(option, value)) next[option.id] = value;
    }
    return next;
  }
  return modelOptions(model, draft.optionsInherited ? reusableOptions(model, draft.options) : draft.options);
}

const preferenceKey = (hostId: string, loginId: string, model?: string) =>
  key(hostId, "composer." + JSON.stringify([loginId, model]));

function readOptions(key: string): OptionSelections {
  try { return optionSelectionsSchema.parse(JSON.parse(localStorage.getItem(key) ?? "{}")); }
  catch { return {}; }
}

export function rememberedModel(hostId: string, loginId: string) {
  try { return localStorage.getItem(key(hostId, "model." + loginId)) ?? undefined; }
  catch { return undefined; }
}

export function optionsForModel(hostId: string, next: CatalogModel, current?: CatalogModel, options: OptionSelections = {}) {
  const shared = readOptions(preferenceKey(hostId, next.loginId));
  const specific = readOptions(preferenceKey(hostId, next.loginId, next.id));
  const sameLogin = current?.loginId === next.loginId;
  const preferred: OptionSelections = {};
  for (const option of next.options) {
    const scope = option.preferenceScope ?? "model";
    const remembered = scope === "session" ? undefined : (scope === "login" ? shared : specific)[option.id];
    const source = sameLogin && current?.options.find(o => o.id === option.id);
    // A restricted model can show its default without replacing the login's choice.
    const restore = source && scope === "login" && validOption(option, remembered) && !validOption(source, remembered);
    const keep = source && (source.preferenceScope ?? "model") === scope &&
      (current?.id === next.id || (scope !== "model" && !restore));
    const value = keep ? options[option.id] ?? remembered : remembered;
    if (validOption(option, value)) preferred[option.id] = value;
  }
  return modelOptions(next, preferred);
}

export function rememberModel(hostId: string, model: CatalogModel, options: OptionSelections, explicit?: OptionSelections) {
  const shared = readOptions(preferenceKey(hostId, model.loginId));
  const specific: OptionSelections = {};
  for (const option of model.options) {
    if (option.preferenceScope === "session") { delete shared[option.id]; continue; }
    const value = options[option.id];
    if (!validOption(option, value)) continue;
    if (option.preferenceScope === "login") {
      if (Object.hasOwn(explicit ?? {}, option.id) || !Object.hasOwn(shared, option.id)) shared[option.id] = value;
    } else specific[option.id] = value;
  }
  remember(key(hostId, "model." + model.loginId), model.id);
  remember(preferenceKey(hostId, model.loginId), JSON.stringify(shared));
  remember(preferenceKey(hostId, model.loginId, model.id), JSON.stringify(specific));
}
