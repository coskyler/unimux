import type { AutoReviewRequirements } from "./generated/v2/AutoReviewRequirements.js";
import type { ModelsRequirements } from "./generated/v2/ModelsRequirements.js";
import type { CodexRpc } from "./rpc.js";

type Requirements = {
  modelProvider?: string | null;
  autoReview?: AutoReviewRequirements | null;
  featureRequirements?: Record<string, boolean> | null;
  allowedApprovalPolicies?: unknown[] | null;
  allowedApprovalsReviewers?: unknown[] | null;
  allowedSandboxModes?: unknown[] | null;
  allowedPermissionProfiles?: Record<string, boolean> | null;
  defaultPermissions?: string | null;
  models?: ModelsRequirements | null;
};
export type RequirementsResponse = { requirements: Requirements | null };

export async function readCodexRequirements(rpc: Pick<CodexRpc, "request">) {
  const response = await rpc.request("configRequirements/read", {}).catch(() => undefined);
  if (response && typeof response === "object" && "requirements" in response &&
      (response.requirements === null || response.requirements && typeof response.requirements === "object" && !Array.isArray(response.requirements))) {
    return response as RequirementsResponse;
  }
}
