import { toolResult, type ToolFile } from "../types.js";
import type { PlanStep, ToolCategory, ToolUpdate } from "@unimux/daemon-protocol";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const string = (value: unknown) => typeof value === "string" ? value : undefined;

const categories: Record<string, ToolCategory> = {
  Read: "read", Glob: "search", Grep: "search", Edit: "edit", Write: "edit", MultiEdit: "edit",
  NotebookEdit: "edit", Bash: "command", WebSearch: "webSearch", WebFetch: "read",
  Agent: "subagent", Task: "subagent", TaskOutput: "subagent", TodoWrite: "plan",
};

export function claudeTool(itemId: string, name: string, input: unknown): ToolUpdate {
  const fields = record(input);
  const category = (Object.hasOwn(categories, name) ? categories[name] : undefined) ?? (name.startsWith("mcp__") ? "mcp" : "tool");
  const path = string(fields?.file_path ?? fields?.notebook_path);
  const target = path ?? string(fields?.command ?? fields?.query ?? fields?.pattern ?? fields?.url ?? fields?.description);
  const steps: PlanStep[] | undefined = name === "TodoWrite" && Array.isArray(fields?.todos)
    ? fields.todos.flatMap(raw => {
      const todo = record(raw);
      if (!todo || typeof todo.content !== "string") return [];
      return [{ text: todo.content, status: todo.status === "completed" ? "completed" : todo.status === "in_progress" ? "running" : "pending" }];
    }) : undefined;
  return { type: "tool.updated", itemId, name, category, status: "running",
    ...(target && { target }), ...(path && { paths: [path] }),
    ...(fields && Object.keys(fields).length && { detail: JSON.stringify(fields) }),
    ...(name === "Edit" && path && typeof fields?.old_string === "string" && typeof fields.new_string === "string" && {
      fileChanges:[{path,operation:"update" as const,diff:fields.old_string.split("\n").map(line=>"-"+line).join("\n")+"\n"+fields.new_string.split("\n").map(line=>"+"+line).join("\n")}]
    }),
    ...(steps?.length && { steps }) };
}

export function claudeToolResult(tool: ToolUpdate, content: unknown, failed: boolean) {
  const files: ToolFile[] = [];
  const text: string[] = [];
  if (typeof content === "string") text.push(content);
  if (Array.isArray(content)) for (const raw of content) {
    const block = record(raw);
    if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
    if (block?.type !== "image") continue;
    const source = record(block.source);
    if (source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string")
      files.push({ data: source.data, mimeType: source.media_type });
  }
  return toolResult({ ...tool, status: failed ? "failed" : "completed", output: text.length ? text.join("\n") : undefined }, files);
}
