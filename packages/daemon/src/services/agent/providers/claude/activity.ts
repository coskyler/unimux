import type { PlanStep, ToolCategory, ToolUpdate } from "@unimux/daemon-protocol";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const string = (value: unknown) => typeof value === "string" ? value : undefined;

const categories: Record<string, ToolCategory> = {
  Read: "read", Glob: "search", Grep: "search", Edit: "edit", Write: "edit", MultiEdit: "edit",
  NotebookEdit: "edit", Bash: "command", WebSearch: "webSearch", WebFetch: "webSearch",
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

export function claudeToolOutput(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return;
  const lines = content.flatMap(raw => {
    const block = record(raw);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  return lines.length ? lines.join("\n") : undefined;
}
