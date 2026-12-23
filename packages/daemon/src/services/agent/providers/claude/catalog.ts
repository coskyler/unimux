import type { AccountInfo, ModelInfo, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import { validOption, type ProviderDetails, type ProviderOption } from "@unimux/daemon-protocol";
import { effortOption } from "../options.js";
import { probeClaudeModel } from "./settings.js";
import { claudePermissionChoices, claudePolicyAvailable } from "./permissions.js";

/** Native model rows and effective non-permission configuration are the catalog authority. */
export function claudeCatalog(models: ModelInfo[], settings: ResolvedSettings | undefined, apiProvider?: AccountInfo["apiProvider"]): ProviderDetails {
  // The SDK ignores persisted Fast mode on Vertex. Require a known backend to reuse it.
  const sessionOnly = !apiProvider || apiProvider === "vertex" || !claudePolicyAvailable(settings) || settings.effective.fastModePerSessionOptIn;
  const nativeDefault = models.find(model => model.value === "default");
  const named = models.filter(model => model.value && model.value !== "default");
  const configured = nativeDefault?.resolvedModel ?? settings?.effective.model;
  const preferred = named.find(model => configured && (model.resolvedModel === configured || model.value === configured)) ??
    (nativeDefault && nativeDefault.resolvedModel ? { ...nativeDefault, value: nativeDefault.resolvedModel } :
      configured ? { value: configured, displayName: configured, description: "Provider-configured model" } :
      nativeDefault ?? named[0]);
  const catalog = preferred && !named.includes(preferred) && !named.some(row => row.value === preferred.value) ? [preferred, ...named] : named;
  return { models: catalog.map(model => {
    const effective = settings?.effective;
    const modelSettings = effective?.modelSettings?.[model.resolvedModel ?? model.value] ?? effective?.modelSettings?.[model.value];
    // supportedModels already resolves caps and canonical per-model exemptions.
    const levels = model.supportedEffortLevels;
    const effort = model.supportsEffort === false || !Array.isArray(levels) ? undefined :
      effortOption(levels.map(id => ({ id })), [modelSettings?.effortLevel, effective?.effortLevel]);
    const fast = model.supportsFastMode === true;
    const options: ProviderOption[] = [
      ...(effort ? [{ ...effort, live: true }] : []),
      { id: "permissions", command: "permissions", role: "permissions", preferenceScope: "login", name: "Permissions", type: "select", choices: claudePermissionChoices(model, settings), defaultValue: "default", overriddenBy: { id: "agentMode", value: "plan", label: "Plan permissions" } },
      { id: "speed", command: "speed", role: "speed", name: "Speed", type: "select",
        choices: [{ id: "normal", name: "Normal", icon: "gauge" }, ...(fast ? [{ id: "fast", name: "Fast", icon: "zap" as const }] : [])],
        preferenceScope: sessionOnly ? "session" : "model",
        defaultValue: fast && effective?.fastMode === true && !sessionOnly ? "fast" : "normal", live: true },
      { id: "agentMode", command: "plan", role: "mode", preferenceScope: "login", name: "Plan mode", type: "select", toggleChoice: "plan", choices: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan", icon: "list-checks" }], defaultValue: "agent" },
    ];
    return { id: model.value, name: model.displayName, description: model.description, resolvedModel: model.resolvedModel, isDefault: model.value === preferred?.value, options };
  }) };
}

export async function enrichClaudeCatalog(details: ProviderDetails, discovery: Parameters<typeof probeClaudeModel>[0], signal: AbortSignal) {
  // Resetting effort can turn off Ultracode for later probes on the same query.
  // Capture each model's workflow state before resetting any flags.
  for (const model of details.models) {
    const applied = await probeClaudeModel(discovery, model, signal);
    if (signal.aborted) return;
    if (applied?.ultracodeAvailable) model.options.push({
      id: "ultracode", command: "ultracode", type: "toggle", name: "Ultracode", icon: "code-xml", description: "Native Claude workflow mode", defaultValue: applied.ultracode ?? false, live: true,
    });
  }
  for (const model of details.models) {
    const option = model.options.find(o => o.id === "effort");
    if (option?.type !== "select" || option.defaultValue !== undefined) continue;
    const applied = await probeClaudeModel(discovery, model, signal, { effortLevel: null });
    if (signal.aborted) return;
    if (validOption(option, applied?.effort)) option.defaultValue = applied.effort;
  }
}
