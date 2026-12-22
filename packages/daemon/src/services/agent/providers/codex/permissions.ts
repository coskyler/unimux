import type { SettingChoice } from "@unimux/daemon-protocol";
import { readCodexRequirements, type RequirementsResponse } from "./requirements.js";
import { codexPages } from "./pages.js";
import type { CodexRpc } from "./rpc.js";
import type { ExperimentalFeature } from "./generated/v2/ExperimentalFeature.js";
import type { PermissionProfileSummary } from "./generated/v2/PermissionProfileSummary.js";
import type { SandboxMode } from "./generated/v2/SandboxMode.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";

type NativePolicy = Pick<TurnStartParams, "approvalPolicy" | "approvalsReviewer" | "sandboxPolicy"> & { permissions?: string };
type Reader = Pick<CodexRpc, "request">;

const defaultChoice: SettingChoice = { id: "default", name: "Default permissions", icon: "shield" };
const modes: { choice: SettingChoice; policy: NativePolicy; sandbox?: SandboxMode; autoReview?: true }[] = [
  {
    choice: { id: "askUntrusted", name: "Ask for untrusted commands", icon: "lock-keyhole" },
    policy: { approvalPolicy: "untrusted", approvalsReviewer: "user" },
  },
  {
    choice: { id: "autoReview", name: "Auto-review", icon: "shield-check" },
    policy: { approvalPolicy: "on-request", approvalsReviewer: "auto_review" },
    autoReview: true,
  },
  {
    choice: { id: "fullAccess", name: "Full access", icon: "shield-alert", caution: true, description: "No sandbox or routine approval prompts. Provider-managed restrictions still apply." },
    policy: { approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } },
    sandbox: "danger-full-access",
  },
];

function allowed(values: unknown[] | null | undefined, value: unknown) {
  return values == null || Array.isArray(values) && values.includes(value);
}

const profilePrefix = "profile:";
export function profileChoiceId(id: string) { return profilePrefix + id; }
const unrestricted = ":danger-full-access";
const profileSandboxes = new Map<string, SandboxMode>([
  [":read-only", "read-only"], [":workspace", "workspace-write"], [unrestricted, "danger-full-access"], [":unrestricted", "danger-full-access"],
]);

export async function readProfiles(rpc: Reader, cwd?: string): Promise<PermissionProfileSummary[] | undefined> {
  const profiles = new Map<string, PermissionProfileSummary>();
  try {
    for await (const page of codexPages<PermissionProfileSummary>(rpc, "permissionProfile/list", { cwd })) {
      for (const profile of page) {
        if (!profile || typeof profile.id !== "string" || !profile.id || profiles.has(profile.id)) return [];
        profiles.set(profile.id, profile);
      }
    }
    return [...profiles.values()];
  } catch (error) {
    // Only a missing RPC means there is no profile policy to consult.
    return (error as { code?: number })?.code === -32601 && !profiles.size ? undefined : [];
  }
}

export async function readAutoReview(rpc: Reader, threadId?: string) {
  try {
    for await (const page of codexPages<ExperimentalFeature>(rpc, "experimentalFeature/list", { threadId })) {
      const feature = page.find(row => row.name === "guardian_approval");
      if (feature) return feature.stage !== "removed" && feature.enabled === true;
    }
  } catch { /* An explicit native reviewer can also confirm availability. */ }
}

function profileAllowed(row: PermissionProfileSummary, policy: RequirementsResponse["requirements"]) {
  const restriction = policy?.allowedPermissionProfiles;
  const sandbox = profileSandboxes.get(row.id);
  return row.allowed === true &&
    (!sandbox || allowed(policy?.allowedSandboxModes, sandbox)) &&
    (restriction == null || Object.hasOwn(restriction, row.id) && restriction[row.id] === true);
}

function requiresReview(response: RequirementsResponse | undefined, model?: string) {
  const required = response?.requirements?.autoReview?.requiredOnModels;
  // Codex accepts either a model slug or its provider-qualified alias.
  return typeof model === "string" && Array.isArray(required) && required.includes(model.replace(/^[a-zA-Z0-9_-]+\//, ""));
}

export function codexPermissionChoices(response: RequirementsResponse | undefined, autoReview: boolean,
  { configuredProfile, profiles, model }: { configuredProfile?: unknown; profiles?: PermissionProfileSummary[]; model?: string } = {}): SettingChoice[] {
  // Only an explicit null confirms that the server has no managed requirements.
  if (!response) return [defaultChoice];
  const policy = response.requirements;
  const required = requiresReview(response, model);
  const permitted = profiles?.filter(row => profileAllowed(row, policy) &&
    !(required && profileSandboxes.get(row.id) === "danger-full-access"));
  const shortcuts = modes.filter(mode =>
    (!required || mode.autoReview) &&
    (!mode.autoReview || autoReview && policy?.featureRequirements?.guardian_approval !== false) &&
    allowed(policy?.allowedApprovalPolicies, mode.policy.approvalPolicy) &&
    allowed(policy?.allowedApprovalsReviewers, mode.policy.approvalsReviewer) &&
    (!mode.sandbox || (allowed(policy?.allowedSandboxModes, mode.sandbox) &&
      (permitted ? permitted.some(row => row.id === unrestricted) :
        canRestoreProfile(configuredProfile) && !policy?.allowedPermissionProfiles && !policy?.defaultPermissions)))
  ).map(mode => mode.choice);
  const choices = [defaultChoice, ...shortcuts];
  for (const row of permitted ?? []) {
    choices.push({
      id: profileChoiceId(row.id), name: "Profile · " + row.id, hiddenFromPicker: true,
      description: typeof row.description === "string" ? row.description : undefined,
      icon: "shield", ...(profileSandboxes.get(row.id) === "danger-full-access" && { caution: true }),
    });
  }
  return choices;
}

function canRestoreProfile(id: unknown) {
  // Built-in profiles round-trip through the legacy SandboxPolicy API; a
  // custom permission profile may have additional restrictions it cannot express.
  return id == null || typeof id === "string" && profileSandboxes.has(id);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Exact native baseline, not a client-invented workspace or network policy. */
export function codexPermissionBaseline(response: unknown): NativePolicy {
  const result = object(response);
  const sandbox = object(result?.sandbox);
  const type = sandbox?.type;
  const profile = object(result?.activePermissionProfile);
  let sandboxPolicy: NativePolicy["sandboxPolicy"];
  if (sandbox && canRestoreProfile(profile?.id) && profile?.extends == null && (type === "readOnly" && typeof sandbox.networkAccess === "boolean" ||
      type === "workspaceWrite" && Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.every(path => typeof path === "string") &&
        typeof sandbox.networkAccess === "boolean" && typeof sandbox.excludeTmpdirEnvVar === "boolean" && typeof sandbox.excludeSlashTmp === "boolean" ||
      type === "dangerFullAccess" || type === "externalSandbox" && ["restricted", "enabled"].includes(String(sandbox.networkAccess)))) {
    sandboxPolicy = sandbox as NativePolicy["sandboxPolicy"];
  }
  const permissions = typeof profile?.id === "string" && profile.id ? profile.id : undefined;
  return { ...(permissions && { permissions }), approvalPolicy: result?.approvalPolicy as NativePolicy["approvalPolicy"],
    approvalsReviewer: typeof result?.approvalsReviewer === "string" ? result.approvalsReviewer as NativePolicy["approvalsReviewer"] : undefined,
    sandboxPolicy };
}

/** The same native preset definitions drive discovery and turn application. */
export class CodexPermissions {
  private restoreSandbox: "profile" | "sandbox" | undefined;
  constructor(private readonly baseline: NativePolicy) {}

  get summary() {
    return [this.baseline.sandboxPolicy?.type, typeof this.baseline.approvalPolicy === "string" && this.baseline.approvalPolicy].filter(Boolean).join(" · ") || undefined;
  }

  async forTurn(value: unknown, rpc: Reader,
    { cwd, threadId, model }: { cwd?: string; threadId?: string; model?: string } = {}): Promise<NativePolicy> {
    const choice = value ?? defaultChoice.id;
    const mode = modes.find(mode => mode.choice.id === choice);
    const profile = typeof choice === "string" && choice.startsWith(profilePrefix) ? choice.slice(profilePrefix.length) : undefined;
    if (!mode && !profile && choice !== defaultChoice.id) throw new Error("Unsupported Codex permission mode");

    const baseline = this.baseline;
    let permissions: string | undefined;
    let sandboxPolicy: NativePolicy["sandboxPolicy"];
    const [requirements, profiles, auto] = await Promise.all([
      mode || profile || model ? readCodexRequirements(rpc) : undefined,
      mode?.sandbox || profile ? readProfiles(rpc, cwd) : undefined,
      mode?.autoReview ? readAutoReview(rpc, threadId) : undefined,
    ]);
    if (mode || profile) {
      const choices = codexPermissionChoices(requirements, auto ?? baseline.approvalsReviewer === "auto_review", { model, profiles });
      if (!choices.some(option => option.id === choice)) {
        throw new Error("Codex does not currently allow " + (mode?.choice.name ?? "this permission profile") + ".");
      }
      if (mode && (!baseline.approvalPolicy || !baseline.approvalsReviewer)) {
        throw new Error("Codex did not report a restorable default approval policy.");
      }
      if (profile || mode?.sandbox) {
        permissions = profile ?? (profiles && unrestricted);
        sandboxPolicy = permissions ? undefined : mode?.policy.sandboxPolicy;
        if (!baseline.approvalPolicy || baseline.sandboxPolicy?.type === "externalSandbox" ||
            (!baseline.sandboxPolicy && !(permissions && baseline.permissions))) {
          throw new Error("Codex did not report a restorable default permission policy.");
        }
        // A failed start may already have changed the native thread.
        this.restoreSandbox = permissions && baseline.permissions ? "profile" : "sandbox";
      }
    }
    if (this.restoreSandbox && !permissions && !sandboxPolicy) {
      if (this.restoreSandbox === "profile") permissions = baseline.permissions;
      else sandboxPolicy = baseline.sandboxPolicy;
    }
    return {
      approvalPolicy: mode?.policy.approvalPolicy ?? baseline.approvalPolicy,
      // Omit a conflicting reviewer so Codex applies its required reviewer on a model switch.
      approvalsReviewer: mode?.policy.approvalsReviewer ?? (requiresReview(requirements, model) ? undefined : baseline.approvalsReviewer),
      ...(permissions ? { permissions } : { sandboxPolicy }),
    };
  }
}
