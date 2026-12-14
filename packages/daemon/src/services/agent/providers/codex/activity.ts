import type { ActivityUpdate, PlanStep, ToolCategory, ToolUpdate } from "@unimux/daemon-protocol";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const preview = (value: unknown) => value == null ? undefined : JSON.stringify(value, (_key, entry:unknown) => {
  const block = record(entry);
  return block?.type === "image" && typeof block.data === "string" ? {type:"image",mimeType:block.mimeType} : entry;
});

export function codexPlan(params: Record<string, unknown>, itemId: string): ActivityUpdate | undefined {
  if (!Array.isArray(params.plan)) return;
  const steps: PlanStep[] = params.plan.flatMap(raw => {
    const step = record(raw);
    if (!step || typeof step.step !== "string") return [];
    return [{ text: step.step, status: step.status === "completed" ? "completed" : step.status === "inProgress" ? "running" : "pending" }];
  });
  if (!steps.length) return;
  return { type: "activity.updated", category: "plan", itemId, name: "Plan",
    status: steps.every(step => step.status === "completed") ? "completed" : "running", steps, detail: string(params.explanation) };
}

/** Normalize native facts. Do not infer intentions by parsing arbitrary shell commands. */
export function codexActivity(item: Record<string, unknown>, complete: boolean): ActivityUpdate | undefined {
  if (typeof item.id !== "string") return;
  const itemId = item.id;
  const failed = item.status === "failed" || item.status === "declined" || item.success === false ||
    (typeof item.exitCode === "number" && item.exitCode !== 0);
  const status = !complete ? "running" : item.status === "interrupted" ? "interrupted" : failed ? "failed" : "completed";
  if (item.type === "reasoning") {
    const detail = strings(item.summary).join("\n\n");
    return { type: "activity.updated", category: "reasoning", itemId, name: "Reasoning", status, ...(detail && { detail }) };
  }
  if (item.type === "plan") return { type: "activity.updated", category: "plan", itemId, name: "Proposed plan", status, detail: string(item.text) };
  if (item.type === "contextCompaction") return { type: "activity.updated", category: "compaction", itemId, name: "Context", status };
  const tool = (name: string, category: ToolCategory, fields: Partial<ToolUpdate> = {}): ToolUpdate => ({
    type: "tool.updated", itemId, name, category, status, ...fields,
  });
  switch (item.type) {
    case "commandExecution": {
      const actions = Array.isArray(item.commandActions) ? item.commandActions.map(record).filter(Boolean) : [];
      const onlyRead = actions.length > 0 && actions.every(action => action?.type === "read");
      const onlyList = actions.length > 0 && actions.every(action => action?.type === "listFiles");
      const onlySearch = actions.length > 0 && actions.every(action => action?.type === "search");
      const paths = actions.flatMap(action => typeof action?.path === "string" ? [action.path] : []);
      const command = string(item.command);
      return tool("Command", onlyRead ? "read" : onlyList ? "list" : onlySearch ? "search" : "command", {
        ...(complete && !Array.isArray(item.commandActions) && { category: undefined }),
        ...(paths.length && { paths }), ...(command && { target: command, detail: command }),
        ...(typeof item.aggregatedOutput === "string" && { output: item.aggregatedOutput }),
      });
    }
    case "fileChange": {
      const fileChanges = Array.isArray(item.changes) ? item.changes.flatMap(raw => {
        const change = record(raw), kind = record(change?.kind);
        const operation = kind?.type;
        if (typeof change?.path !== "string" || typeof change.diff !== "string" || (operation !== "add" && operation !== "delete" && operation !== "update")) return [];
        return [{path:change.path,operation,diff:change.diff,movePath:string(kind?.move_path)}] as const;
      }) : [];
      const paths = Array.isArray(item.changes) ? item.changes.flatMap(raw => typeof record(raw)?.path === "string" ? [record(raw)!.path as string] : []) : [];
      return tool("File change", "edit", { ...(paths.length && { paths }), ...(fileChanges.length && {fileChanges:[...fileChanges]}) });
    }
    case "webSearch": return tool("Web search", "webSearch", { target: string(item.query), detail: string(item.query) });
    case "mcpToolCall": return tool(string(item.tool) ?? "MCP tool", "mcp", {
      target: [string(item.server), string(item.tool)].filter(Boolean).join(" / ") || undefined,
      detail: preview(item.arguments), output: preview(item.result ?? item.error),
    });
    case "dynamicToolCall": return tool(string(item.tool) ?? "Tool", "tool", { detail: preview(item.arguments), output: preview(item.contentItems) });
    case "collabAgentToolCall": return tool("Agent", "subagent", { target: string(item.tool), detail: string(item.prompt) });
    case "subAgentActivity": return tool("Agent", "subagent", { target: string(item.agentPath), detail: string(item.kind) });
    case "imageView": return tool("Image", "read", { target: string(item.path), detail: string(item.path) });
    default: return;
  }
}
