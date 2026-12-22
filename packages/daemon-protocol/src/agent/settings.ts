import type { AttachmentInputs } from "./attachments.js";

/** The provider owns option names, values, defaults, and availability. */
export type OptionValue = string | boolean;
export type OptionSelections = Record<string, OptionValue>;
export type ChatSettings = {
  model?: string;
  options?: OptionSelections;
};
export type SettingIcon = "shield" | "shield-alert" | "shield-check" | "pen-line" | "ban" | "lock-keyhole" | "gauge" | "zap" | "clock" | "fast-forward" | "list-checks" | "code-xml";
export type SettingChoice = {
  id: string;
  name: string;
  icon?: SettingIcon;
  description?: string;
  caution?: true;
  /** Valid for saved selections and runtime reports, but omitted from the picker. */
  hiddenFromPicker?: true;
};
interface OptionBase {
  id: string;
  name: string;
  description?: string;
  /** Preferred local slash command spelling, without the leading slash. */
  command?: string;
  role?: "reasoning" | "speed" | "permissions" | "mode";
  /** An explicit native mode can temporarily own another setting. */
  overriddenBy?: { id: string; value: OptionValue; label: string };
  /** Whether the adapter can apply this option to an already running turn. */
  live?: boolean;
  /** Defaults to the current model. A session choice stays in its own draft or conversation. */
  preferenceScope?: "model" | "login" | "session";
}
export type ProviderOption = OptionBase & (
  | { type: "select"; choices: SettingChoice[]; toggleChoice?: string; defaultValue?: string }
  | { type: "toggle"; icon?: SettingIcon; defaultValue?: boolean }
);
export interface ProviderModel {
  id: string;
  name: string;
  description?: string;
  resolvedModel?: string;
  isDefault?: boolean;
  options: ProviderOption[];
  /** Overrides the login-wide input formats for this model. */
  attachments?: AttachmentInputs;
}
export function validOption(option: ProviderOption, value: unknown): value is OptionValue {
  return option.type === "toggle" ? typeof value === "boolean" : typeof value === "string" && option.choices.some(choice => choice.id === value);
}
export function selectModel(models: ProviderModel[], id?: string) {
  return id ? models.find(model => model.id === id) ?? models.find(model => model.resolvedModel === id) : models.find(model => model.isDefault) ?? models[0];
}
/** Only selections actually supported on the target model are carried across. */
export function modelOptions(model: ProviderModel | undefined, preferred: OptionSelections = {}): OptionSelections {
  return Object.fromEntries((model?.options ?? []).flatMap(option => {
    const value = Object.hasOwn(preferred, option.id) && validOption(option, preferred[option.id]) ? preferred[option.id] : option.defaultValue;
    return value === undefined || !validOption(option, value) ? [] : [[option.id, value]];
  }));
}
export function mergeSettings(current: ChatSettings, patch: ChatSettings): ChatSettings {
  const model = patch.model ?? current.model;
  return {
    ...(model !== undefined && { model }),
    options: patch.model !== undefined && patch.options !== undefined ? { ...patch.options } : { ...current.options, ...patch.options },
  };
}
