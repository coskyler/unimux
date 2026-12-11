import { selectModel } from "@unimux/daemon-protocol";
import type { TitleRequest } from "../types.js";
import type { CodexRpc } from "./rpc.js";

export async function codexTitle(rpc: CodexRpc, { instructions, input, model, models, cwd, signal }: TitleRequest) {
  const selected = models.find(entry => /(?:mini|luna)/i.test(entry.id)) ?? selectModel(models, model);
  if (!selected) return;
  const { config } = await rpc.request("config/read", { cwd, includeLayers: false }) as { config: Record<string, unknown> };
  // Keep custom backends and their credentials inside the configured provider.
  if ((config.model_provider && config.model_provider !== "openai") || config.openai_base_url ||
    process.env.OPENAI_BASE_URL || config.chatgpt_base_url && config.chatgpt_base_url !== "https://chatgpt.com/backend-api/") return;
  const auth = await rpc.request("getAuthStatus", { includeToken: true, refreshToken: false }) as { authMethod?: string; authToken?: string };
  if (!auth.authToken) return;
  const endpoint = auth.authMethod === "chatgpt" ? "https://chatgpt.com/backend-api/codex/responses" :
    auth.authMethod === "apikey" ? "https://api.openai.com/v1/responses" : undefined;
  if (!endpoint) return;
  const result = await fetch(endpoint, { method: "POST", signal, redirect: "error",
    headers: { authorization: "Bearer " + auth.authToken, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ model: selected.id, instructions,
      input: [{ role: "user", content: [{ type: "input_text", text: input }] }], tools: [], store: false, stream: true }),
  });
  if (!result.ok) { await result.body?.cancel(); return; }
  const lines = (await result.text()).split(/\r?\n/);
  let title = "";
  for (const line of lines) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const event = JSON.parse(line.slice(6)) as { type: string; delta?: string };
    if (event.type === "response.output_text.delta") title += event.delta ?? "";
    if (event.type === "response.completed") return title;
  }
}
