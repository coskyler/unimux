import type { ProviderOption, SettingChoice } from "@unimux/daemon-protocol";

export function optionName(id: string) {
  return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1);
}

/** Adapters supply levels in display order and defaults in precedence order. */
export function effortOption(levels: readonly Pick<SettingChoice, "id" | "description">[], defaults: readonly unknown[]): ProviderOption | undefined {
  const choices = new Map<string, SettingChoice>();
  for (const { id, description } of levels) {
    if (typeof id !== "string" || !id.trim() || choices.has(id)) continue;
    choices.set(id, { id, name: optionName(id), description });
  }
  if (!choices.size) return;
  const defaultValue = defaults.find((id): id is string => typeof id === "string" && choices.has(id));
  return { id: "effort", command: "effort", role: "reasoning", name: "Effort", type: "select", choices: [...choices.values()], defaultValue };
}
