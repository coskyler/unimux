import type { ModelInfo, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderDetails, ProviderOption } from "@unimux/daemon-protocol";
import { discoverUltracode } from "./settings.js";
import { claudePermissionChoices } from "./permissions.js";

const effortLevels = ["low", "medium", "high", "xhigh", "max"];
function effortName(id: string) { return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1); }

/** Native model rows and effective non-permission configuration are the catalog authority. */
export async function claudeCatalog(models: ModelInfo[], settings: ResolvedSettings | undefined,
  discovery: Parameters<typeof discoverUltracode>[0], signal: AbortSignal): Promise<ProviderDetails> {
  const nativeDefault = models.find(model => model.value === "default");
  const named = models.filter(model => model.value && model.value !== "default");
  const configured = nativeDefault?.resolvedModel ?? settings?.effective.model;
  const preferred = named.find(model => configured && (model.resolvedModel === configured || model.value === configured)) ??
    (nativeDefault && nativeDefault.resolvedModel ? { ...nativeDefault, value: nativeDefault.resolvedModel } :
      configured ? { value: configured, displayName: configured, description: "Provider-configured model" } :
      nativeDefault ?? named[0]);
  const catalog = preferred && !named.includes(preferred) && !named.some(row => row.value === preferred.value) ? [preferred, ...named] : named;
  const ultracode = await discoverUltracode(discovery, catalog, signal);
  return { models: catalog.map(model => {
    const modelConfig = (source?: ResolvedSettings["effective"]) => source?.modelSettings?.[model.resolvedModel ?? model.value] ?? source?.modelSettings?.[model.value];
    const configuredEffort = modelConfig(settings?.effective)?.effortLevel ?? settings?.effective.effortLevel;
    const caps = (settings?.sources ?? []).map(source => modelConfig(source.settings)?.maxEffortLevel ?? source.settings.maxEffortLevel)
      .flatMap(cap => cap ? [effortLevels.indexOf(cap)] : []).filter(index => index >= 0);
    const cap = Math.min(...caps);
    const efforts = model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []).filter(id =>
      !caps.length || (effortLevels.indexOf(id) >= 0 && effortLevels.indexOf(id) <= cap));
    const defaultEffort = configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : "default";
    const options: ProviderOption[] = [
      ...(efforts.length ? [{ id: "effort", command: "effort", name: "Effort", role: "reasoning", type: "select", live: true,
        choices: [{ id: "default", name: "Default" }, ...efforts.map(id => ({id, name: effortName(id)}))], defaultValue: defaultEffort } satisfies ProviderOption] : []),
      { id: "permissions", command: "permissions", role: "permissions", name: "Permissions", type: "select", choices: claudePermissionChoices(model, settings), defaultValue: "default", overriddenBy: { id: "agentMode", value: "plan", label: "Plan permissions" } },
      { id: "speed", command: "speed", role: "speed", name: "Speed", type: "select",
        choices: [{ id: "normal", name: "Normal", icon: "gauge" }, ...(model.supportsFastMode ? [{ id: "fast", name: "Fast", icon: "zap" as const }] : [])],
        ...(settings?.effective.fastModePerSessionOptIn && { sessionOnly: true }),
        defaultValue: model.supportsFastMode && settings?.effective.fastMode && !settings.effective.fastModePerSessionOptIn ? "fast" : "normal", live: true },
      { id: "agentMode", command: "plan", role: "mode", name: "Plan mode", type: "select", toggleChoice: "plan", choices: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan", icon: "list-checks" }], defaultValue: "agent" },
    ];
    if (ultracode.has(model.value)) options.push({
      id: "ultracode", command: "ultracode", type: "toggle", name: "Ultracode", icon: "code-xml", description: "Native Claude workflow mode", defaultValue: ultracode.get(model.value), live: true,
    });
    return { id: model.value, name: model.displayName, description: model.description, resolvedModel: model.resolvedModel, isDefault: model.value === preferred?.value, options };
  }) };
}
