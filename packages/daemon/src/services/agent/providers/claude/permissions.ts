import type { ModelInfo, PermissionMode, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { OptionSelections, SettingChoice } from "@unimux/daemon-protocol";

type PermissionChoice = SettingChoice & { id: Exclude<PermissionMode, "plan"> };
const choices: PermissionChoice[] = [
  { id: "default", name: "Default permissions", icon: "shield" },
  { id: "acceptEdits", name: "Accept edits", icon: "pen-line" },
  { id: "dontAsk", name: "Deny unapproved tools", icon: "ban" },
  { id: "auto", name: "Auto-review", icon: "shield-check" },
  { id: "bypassPermissions", name: "Full access", icon: "shield-alert", caution: true, description: "Skip routine permission prompts. Claude's managed settings and explicit permission rules still apply." },
];

export function claudePolicyAvailable(settings: ResolvedSettings | undefined): settings is ResolvedSettings {
  return !!settings && !settings.machinePolicy?.didNotLoad && !settings.machinePolicy?.registryPolicyDifferedFromFingerprint;
}

export function claudeFullAccessAvailable(settings: ResolvedSettings | undefined, root = process.getuid?.() === 0) {
  if (root || !claudePolicyAvailable(settings)) return false;
  return ![settings.effective, ...settings.sources.map(source => source.settings)].some(
    source => source.permissions?.disableBypassPermissionsMode === "disable");
}

export function claudeAutoAllowed(settings: ResolvedSettings | undefined) {
  return claudePolicyAvailable(settings) &&
    settings.effective.disableAutoMode !== "disable" && settings.effective.permissions?.disableAutoMode !== "disable";
}

export function claudePermissionChoices(model: ModelInfo, settings: ResolvedSettings | undefined): SettingChoice[] {
  return choices.filter(choice => choice.id === "auto" ? model.supportsAutoMode === true && claudeAutoAllowed(settings) :
    choice.id === "bypassPermissions" ? claudeFullAccessAvailable(settings) : true);
}

export function claudePermissionMode(options: OptionSelections): PermissionMode {
  if (options.agentMode === "plan") return "plan";
  const choice = choices.find(choice => choice.id === (options.permissions ?? "default"));
  if (!choice) throw new Error("Unsupported Claude permission mode");
  return choice.id;
}
