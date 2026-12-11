import { tmpdir } from "node:os";
import { addAbortListener } from "node:events";
import type { TitleRequest } from "../types.js";
import { claudeExecutable } from "./executable.js";

export const claudeTitles = { defaultModel: "haiku", generate: claudeTitle };

async function claudeTitle({ instructions, input, model, signal }: TitleRequest) {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  signal.throwIfAborted();
  const controller = new AbortController();
  const cancellation = addAbortListener(signal, () => controller.abort());
  const response = query({ prompt: input, options: {
    model,
    cwd: tmpdir(), systemPrompt: instructions, tools: [], strictMcpConfig: true, mcpServers: {},
    settingSources: [], settings: { disableAllHooks: true }, persistSession: false, maxTurns: 2,
    outputFormat: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false } },
    pathToClaudeCodeExecutable: claudeExecutable(), abortController: controller,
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
