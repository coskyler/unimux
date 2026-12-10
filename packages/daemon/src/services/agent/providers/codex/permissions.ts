import type { SettingChoice } from "@unimux/daemon-protocol";
import type { SandboxMode } from "./generated/v2/SandboxMode.js";
import type { TurnStartParams } from "./generated/v2/TurnStartParams.js";

type NativePolicy = Pick<TurnStartParams, "approvalPolicy" | "approvalsReviewer" | "sandboxPolicy">;
type Requirements = {
  allowedApprovalPolicies?: unknown[] | null;
  allowedApprovalsReviewers?: unknown[] | null;
  allowedSandboxModes?: unknown[] | null;
  allowedPermissionProfiles?: Record<string, boolean> | null;
  defaultPermissions?: string | null;
};
type RequirementsResponse = { requirements: Requirements | null };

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

export function codexPermissionChoices(response: RequirementsResponse | undefined, autoReview: boolean, configuredProfile?: unknown): SettingChoice[] {
  const policy = response?.requirements;
  return [defaultChoice, ...modes.filter(mode =>
    (!mode.autoReview || autoReview) &&
    allowed(policy?.allowedApprovalPolicies, mode.policy.approvalPolicy) &&
    allowed(policy?.allowedApprovalsReviewers, mode.policy.approvalsReviewer) &&
    // A profile-managed deployment remains with its native policy. Do not
    // synthesize a legacy sandbox override when those requirements are unknown.
    (!mode.sandbox || canRestoreProfile(configuredProfile) && response && (policy === null || policy && !policy.allowedPermissionProfiles && !policy.defaultPermissions &&
      allowed(policy.allowedSandboxModes, mode.sandbox))),
  ).map(mode => mode.choice)];
}

export async function readCodexPermissionRequirements(rpc: { request(method: string, params: unknown): Promise<unknown> }) {
  const response = await rpc.request("configRequirements/read", {}).catch(() => undefined);
  if (response && typeof response === "object" && "requirements" in response &&
      (response.requirements === null || response.requirements && typeof response.requirements === "object" && !Array.isArray(response.requirements))) {
    return response as RequirementsResponse;
  }
}

function canRestoreProfile(id: unknown) {
  // Built-in profiles round-trip through the legacy SandboxPolicy API; a
  // custom permission profile may have additional restrictions it cannot express.
  return id == null || typeof id === "string" && [":read-only", ":workspace", ":danger-full-access", ":unrestricted"].includes(id);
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
  return { approvalPolicy: result?.approvalPolicy as NativePolicy["approvalPolicy"],
    approvalsReviewer: (result?.approvalsReviewer ?? "user") as NativePolicy["approvalsReviewer"], sandboxPolicy };
}

/** The same native preset definitions drive discovery and turn application. */
export class CodexPermissions {
  private restoreSandbox = false;
  constructor(private readonly baseline: NativePolicy) {}

  get summary() {
    return [this.baseline.sandboxPolicy?.type, typeof this.baseline.approvalPolicy === "string" && this.baseline.approvalPolicy].filter(Boolean).join(" · ") || undefined;
  }

  async forTurn(value: unknown, rpc: Parameters<typeof readCodexPermissionRequirements>[0]): Promise<NativePolicy> {
    const choice = value ?? defaultChoice.id;
    const mode = modes.find(mode => mode.choice.id === choice);
    if (!mode && choice !== defaultChoice.id) throw new Error("Unsupported Codex permission mode");
    if (mode?.sandbox) {
      const requirements = await readCodexPermissionRequirements(rpc);
      if (!codexPermissionChoices(requirements, true).some(option => option.id === choice)) {
        throw new Error("Codex does not currently allow Full access.");
      }
      if (!this.baseline.sandboxPolicy || this.baseline.sandboxPolicy.type === "externalSandbox" || !this.baseline.approvalPolicy) {
        throw new Error("Codex did not report a restorable default permission policy.");
      }
      // The turn override persists in this native thread. Restore the exact
      // preceding policy on every subsequent restricted turn, even after a
      // failed start that might have applied settings.
      this.restoreSandbox = true;
    }
    return {
      approvalPolicy: mode?.policy.approvalPolicy ?? this.baseline.approvalPolicy,
      approvalsReviewer: mode?.policy.approvalsReviewer ?? this.baseline.approvalsReviewer,
      sandboxPolicy: mode?.policy.sandboxPolicy ?? (this.restoreSandbox ? this.baseline.sandboxPolicy : undefined),
    };
  }
}
