import type { ProviderDetails, ProviderModel, ProviderOption, SettingChoice, SettingIcon } from "@unimux/daemon-protocol";
import type { CollaborationModeMask } from "./generated/v2/CollaborationModeMask.js";
import type { Model } from "./generated/v2/Model.js";
import type { ModelListParams } from "./generated/v2/ModelListParams.js";
import { modelInputs } from "./inputs.js";
import { codexPages } from "./pages.js";
import { codexPermissionChoices, readAutoReview, readProfiles } from "./permissions.js";
import { readCodexRequirements } from "./requirements.js";
import type { CodexRpc } from "./rpc.js";

type Reader = Pick<CodexRpc, "request">;
const speedIcons = new Map<string, SettingIcon>([
  ["priority", "zap"], ["fast", "zap"], ["flex", "clock"], ["ultrafast", "fast-forward"],
]);

function text(value: unknown) { return typeof value === "string" && value.trim() ? value : undefined; }
function label(id: string) { return id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1); }

function speedOption(model: Model, managed: unknown, configured: unknown): ProviderOption {
  // Only older servers omit serviceTiers. An empty list is authoritative.
  const standard: SettingChoice = { id: "normal", name: "Normal", icon: "gauge" };
  const tiers = new Map([[standard.id, standard]]);
  const rows = model.serviceTiers === undefined && Array.isArray(model.additionalSpeedTiers) ?
    model.additionalSpeedTiers.map(id => ({ id, name: id === "priority" ? "Fast" : undefined, description: undefined })) : model.serviceTiers;
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = text(row?.id);
    if (!id || tiers.has(id)) continue;
    if (id === "default") {
      standard.name = text(row.name) ?? standard.name;
      standard.description = text(row.description);
      continue;
    }
    tiers.set(id, { id, name: text(row.name) ?? label(id), description: text(row.description), icon: speedIcons.get(id) ?? "gauge" });
  }
  function listed(value: unknown) {
    if (value === "default") return "normal";
    if (typeof value === "string" && tiers.has(value)) return value;
    if (value === "fast" && tiers.has("priority")) return "priority";
  }
  return {
    id: "speed", command: "speed", role: "speed", name: "Speed", type: "select", choices: [...tiers.values()],
    defaultValue: listed(managed) ?? listed(configured) ?? listed(model.defaultServiceTier) ?? "normal",
  };
}

async function collaborationModes(rpc: Reader): Promise<SettingChoice[]> {
  const result = await rpc.request("collaborationMode/list", {}).catch(() => undefined) as { data?: CollaborationModeMask[] } | undefined;
  if (!Array.isArray(result?.data)) return [];
  const modes: SettingChoice[] = [];
  const standard = result.data.find(m => m?.mode === "default");
  const plan = result.data.find(m => m?.mode === "plan");
  if (standard) modes.push({ id: "agent", name: text(standard.name) ?? "Agent" });
  if (plan) modes.push({ id: "plan", name: text(plan.name) ?? "Plan", icon: "list-checks" });
  return modes;
}

export async function codexCatalog(rpc: Reader, cwd?: string): Promise<ProviderDetails> {
  const [requirements, profiles, auto, modes, response] = await Promise.all([
    readCodexRequirements(rpc), readProfiles(rpc, cwd), readAutoReview(rpc), collaborationModes(rpc),
    rpc.request("config/read", { includeLayers: false, ...(cwd && { cwd }) }).catch(() => undefined) as Promise<{ config?: Record<string, unknown> } | undefined>,
  ]);
  const config = response?.config ?? {};
  const modelProvider = text(requirements?.requirements?.modelProvider) ?? text(config.model_provider);
  const params: ModelListParams = modelProvider ? { modelProvider } : {};
  const managed = requirements?.requirements?.models?.newThread;
  const preferred = text(managed?.model) ?? text(config.model);
  const autoReview = auto ?? config.approvals_reviewer === "auto_review";
  const models: ProviderModel[] = [];
  for await (const page of codexPages<Model>(rpc, "model/list", params, 100)) {
    for (const model of page) {
      if (model.hidden) continue;
      const isDefault = preferred ? model.model === preferred : model.isDefault;
      const permissions = codexPermissionChoices(requirements, autoReview, { model: model.model, configuredProfile: config.default_permissions, profiles });
      const options: ProviderOption[] = [];
      const efforts = (model.supportedReasoningEfforts ?? []).map(({ reasoningEffort: id, description }) =>
        ({ id, name: label(id), description: text(description) }));
      if (efforts.length) {
        const defaults = [isDefault && managed?.modelReasoningEffort, config.model_reasoning_effort, model.defaultReasoningEffort];
        const defaultValue = defaults.find((id): id is string => efforts.some(choice => choice.id === id));
        options.push({ id: "effort", command: "effort", role: "reasoning", name: "Effort", type: "select", choices: efforts, defaultValue });
      }
      options.push({ id: "permissions", command: "permissions", role: "permissions", preferenceScope: "login", name: "Permissions", type: "select", choices: permissions, defaultValue: "default" },
        speedOption(model, managed?.serviceTier, config.service_tier));
      if (modes.length) options.push({ id: "agentMode", command: "plan", role: "mode", preferenceScope: "login", name: "Plan mode", type: "select",
        toggleChoice: "plan", choices: modes, defaultValue: modes[0]?.id });
      models.push({ id: model.model, name: model.displayName, description: model.description, isDefault, options,
        attachments: modelInputs(model.inputModalities) });
    }
  }
  if (preferred && !models.some(model => model.id === preferred)) models.unshift({ id: preferred, name: preferred, isDefault: true,
    description: "Provider-configured model; optional capabilities not advertised", options: [], attachments: modelInputs([]) });
  const policy = [config.sandbox_mode, config.approval_policy].filter((v): v is string => typeof v === "string");
  return { models, ...(policy.length && { permissionSummary: policy.join(" · ") }) };
}
