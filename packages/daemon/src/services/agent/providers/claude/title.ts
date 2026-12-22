import { tmpdir } from "node:os";
import { addAbortListener } from "node:events";
import type { TitleRequest } from "../types.js";

export async function claudeTitle(
  { instructions, input, model, signal }: TitleRequest,
  runtime: { pathToClaudeCodeExecutable: string; env: NodeJS.ProcessEnv },
) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  signal.throwIfAborted();
  const controller = new AbortController();
  const cancellation = addAbortListener(signal, () => controller.abort());
  const response = query({ prompt: input, options: {
    ...runtime, model,
    cwd: tmpdir(), systemPrompt: instructions, tools: [], strictMcpConfig: true, mcpServers: {},
    settingSources: [], settings: { disableAllHooks: true }, persistSession: false, maxTurns: 2,
    outputFormat: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false } },
    abortController: controller,
  } });
  try {
    for await (const message of response) {
      if (message.type === "result" && message.subtype === "success") {
        const value = message.structured_output as { title?: unknown } | undefined;
        return typeof value?.title === "string" ? value.title : undefined;
      }
    }
  } finally {
    cancellation[Symbol.dispose]();
    response.close();
  }
}
