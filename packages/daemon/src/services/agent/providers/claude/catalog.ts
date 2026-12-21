import type { ModelInfo, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderDetails, ProviderOption } from "@unimux/daemon-protocol";
import { discoverUltracode } from "./settings.js";
import { claudePermissionChoices, claudePolicyAvailable } from "./permissions.js";

function effortName(id: string) { return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1); }

/** Native model rows and effective non-permission configuration are the catalog authority. */
export function claudeCatalog(models: ModelInfo[], settings: ResolvedSettings | undefined): ProviderDetails {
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
    const configuredEffort = modelSettings?.effortLevel ?? effective?.effortLevel;
    // supportedModels already resolves caps and canonical per-model exemptions.
    const levels = model.supportedEffortLevels;
    const efforts = model.supportsEffort === false || !Array.isArray(levels) ? [] :
      [...new Set(levels.filter(id => typeof id === "string" && id.length))];
    const fast = model.supportsFastMode === true;
    const sessionOnly = !claudePolicyAvailable(settings) || effective?.fastModePerSessionOptIn;
    const defaultEffort = configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : "default";
    const options: ProviderOption[] = [
      ...(efforts.length ? [{ id: "effort", command: "effort", name: "Effort", role: "reasoning", type: "select", live: true,
        choices: [{ id: "default", name: "Default" }, ...efforts.map(id => ({id, name: effortName(id)}))], defaultValue: defaultEffort } satisfies ProviderOption] : []),
      { id: "permissions", command: "permissions", role: "permissions", name: "Permissions", type: "select", choices: claudePermissionChoices(model, settings), defaultValue: "default", overriddenBy: { id: "agentMode", value: "plan", label: "Plan permissions" } },
      { id: "speed", command: "speed", role: "speed", name: "Speed", type: "select",
        choices: [{ id: "normal", name: "Normal", icon: "gauge" }, ...(fast ? [{ id: "fast", name: "Fast", icon: "zap" as const }] : [])],
        ...(sessionOnly && { sessionOnly: true }),
        defaultValue: fast && effective?.fastMode === true && !sessionOnly ? "fast" : "normal", live: true },
      { id: "agentMode", command: "plan", role: "mode", name: "Plan mode", type: "select", toggleChoice: "plan", choices: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan", icon: "list-checks" }], defaultValue: "agent" },
    ];
    return { id: model.value, name: model.displayName, description: model.description, resolvedModel: model.resolvedModel, isDefault: model.value === preferred?.value, options };
  }) };
}

export async function addClaudeWorkflows(details: ProviderDetails, discovery: Parameters<typeof discoverUltracode>[0], signal: AbortSignal) {
  for (const model of details.models) {
    const value = await discoverUltracode(discovery, model, signal);
    if (signal.aborted) break;
    if (value !== undefined) model.options.push({
      id: "ultracode", command: "ultracode", type: "toggle", name: "Ultracode", icon: "code-xml", description: "Native Claude workflow mode", defaultValue: value, live: true,
    });
  }
}
