/** Exact provider-authored approval choices; presentation never infers effects from IDs. */
export type ApprovalChoice = { id: string; label: string } & (
  | { effect: "allow"; scope: "once" | "turn" | "session" | "always" }
  | { effect: "deny" | "stop" }
);

export interface ApprovalFileChange {
  path: string;
  operation: "add" | "delete" | "update";
  movePath?: string;
  diff: string;
}

interface ExecutionContext {
  environment?: string;
  additionalPermissions?: string;
}

export type ApprovalDetail =
  | ({ kind: "command"; command: string; cwd?: string; toolInput?: string } & ExecutionContext)
  | { kind: "fileChange"; changes: ApprovalFileChange[]; grantRoot?: string }
  | ({ kind: "network"; host: string; protocol: string; port?: number } & ExecutionContext)
  | { kind: "permissions"; permissions: string }
  | { kind: "tool"; tool: string; input: string };

export interface ApprovalRequest {
  kind: "approval";
  title: string;
  description?: string;
  reason?: string;
  blockedPath?: string;
  detail?: ApprovalDetail;
  itemId?: string;
  choices: ApprovalChoice[];
}
