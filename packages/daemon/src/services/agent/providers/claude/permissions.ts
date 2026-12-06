import type { ModelInfo, PermissionMode, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { OptionSelections, SettingChoice } from "@unimux/daemon-protocol";

type PermissionChoice = SettingChoice & { id: Exclude<PermissionMode, "plan"> };
const choices: PermissionChoice[] = [
  { id: "default", name: "Default permissions" },
  { id: "acceptEdits", name: "Accept edits" },
  { id: "dontAsk", name: "Deny unapproved tools" },
  { id: "auto", name: "Auto-review" },
  { id: "bypassPermissions", name: "Full access", caution: true, description: "Skip routine permission prompts. Claude's managed settings and explicit permission rules still apply." },
];

export function claudeFullAccessAvailable(settings: ResolvedSettings | undefined, root = process.getuid?.() === 0) {
  if (!settings || root || settings.machinePolicy?.didNotLoad || settings.machinePolicy?.registryPolicyDifferedFromFingerprint) return false;
  return ![settings.effective, ...settings.sources.map(source => source.settings)].some(
    source => source.permissions?.disableBypassPermissionsMode === "disable");
}

export function claudePermissionChoices(model: ModelInfo, settings: ResolvedSettings | undefined): SettingChoice[] {
  return choices.filter(choice => choice.id === "auto" ? !!model.supportsAutoMode :
    choice.id === "bypassPermissions" ? claudeFullAccessAvailable(settings) : true);
}

export function claudePermissionMode(options: OptionSelections): PermissionMode {
  if (options.agentMode === "plan") return "plan";
  const choice = choices.find(choice => choice.id === (options.permissions ?? "default"));
  if (!choice) throw new Error("Unsupported Claude permission mode");
  return choice.id;
}
