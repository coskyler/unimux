import type { ApprovalChoice, ApprovalFileChange, ApprovalRequest } from "@unimux/agent-protocol";

export const MAX_APPROVAL_DETAIL_BYTES = 56 * 1024;
export type ApprovalItem =
  | { kind: "fileChange"; changes: ApprovalFileChange[] }
  | { kind: "commandExecution"; command?: string; cwd?: string };

const APPROVALS: ApprovalChoice[] = [
  { id: "accept", label: "Approve once", effect: "allow", scope: "once" },
  { id: "acceptForSession", label: "Approve for this session", effect: "allow", scope: "session" },
  { id: "decline", label: "Deny", effect: "deny" },
  { id: "cancel", label: "Stop working", effect: "stop" },
];

export function codexApprovalChoices(offered: unknown): ApprovalChoice[] {
  return Array.isArray(offered) ? APPROVALS.filter(choice => offered.includes(choice.id)) : APPROVALS;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function codexApprovalItem(item: Record<string, unknown>): ApprovalItem | undefined {
  if (item.type === "fileChange" && Array.isArray(item.changes) && item.changes.length) {
    const changes: ApprovalFileChange[] = [];
    for (const raw of item.changes) {
      const change = record(raw), kind = record(change?.kind);
      const operation = kind?.type;
      if (typeof change?.path !== "string" || typeof change.diff !== "string" ||
        (operation !== "add" && operation !== "delete" && operation !== "update") ||
        (kind?.move_path != null && (operation !== "update" || typeof kind.move_path !== "string"))) return;
      // A native schema extension must not silently drop an approval-relevant field.
      if (Object.keys(change).some(key => !["path", "kind", "diff"].includes(key)) ||
        Object.keys(kind!).some(key => !["type", "move_path"].includes(key))) return;
      changes.push({ path: change.path, operation, diff: change.diff,
        ...(typeof kind?.move_path === "string" && { movePath: kind.move_path }) });
    }
    if (Buffer.byteLength(JSON.stringify(changes)) <= MAX_APPROVAL_DETAIL_BYTES) return { kind: "fileChange", changes };
  } else if (item.type === "commandExecution") {
    const command = nonempty(item.command), cwd = nonempty(item.cwd);
    if (Buffer.byteLength(command ?? "") + Buffer.byteLength(cwd ?? "") <= MAX_APPROVAL_DETAIL_BYTES) {
      return { kind: "commandExecution", command, cwd };
    }
  }
}

/** Only the native request or its precisely correlated item may describe the action. */
export function codexApprovalDescription(kind: ApprovalItem["kind"], params: Record<string, unknown>, item?: ApprovalItem):
  Pick<ApprovalRequest, "title" | "detail" | "reason"> | undefined {
  const reason = nonempty(params.reason);
  if (kind === "fileChange") {
    if (item?.kind !== "fileChange") return;
    return {
      title: "Apply file changes", reason,
      detail: { kind: "fileChange", changes: item.changes, grantRoot: nonempty(params.grantRoot) },
    };
  }
  // A subcommand or terminal-input callback must not inherit enclosing command evidence.
  if (params.kind != null && params.kind !== "command" && params.kind !== "humanCommand") return;
  const enclosing = params.approvalId == null && params.kind !== "humanCommand" &&
    item?.kind === "commandExecution" ? item : undefined;
  const command = nonempty(params.command) ?? enclosing?.command;
  const cwd = nonempty(params.cwd) ?? enclosing?.cwd;
  const environment = nonempty(params.environmentId);
  const additional = params.additionalPermissions;
  if (additional != null && !record(additional)) return;
  const additionalPermissions = additional != null ? JSON.stringify(additional) : undefined;
  const network = record(params.networkApprovalContext);
  if (params.networkApprovalContext != null) {
    const host = nonempty(network?.host), protocol = nonempty(network?.protocol);
    if (!host || !protocol) return;
    return { title: "Allow network access", reason, detail: {
      kind: "network", host, protocol, ...(typeof network?.port === "number" && { port: network.port }),
      environment, additionalPermissions,
    } };
  }
  if (!command || !cwd) return;
  return { title: "Run command", reason, detail: {
    kind: "command", command, cwd, environment, additionalPermissions,
  } };
}
