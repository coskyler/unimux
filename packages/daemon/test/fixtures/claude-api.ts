import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";

// Exercise the real protocol against a pinned external CLI without requiring a developer login or install.
function fixtureExecutable() {
  const sdk = createRequire(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
  const { platform, arch } = process;
  const header = platform === "linux" ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header : undefined;
  const name = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}${header && !header.glibcVersionRuntime ? "-musl" : ""}`;
  return sdk.resolve(`${name}/claude${platform === "win32" ? ".exe" : ""}`);
}

export async function claudeApiFixture() {
  const executable = fixtureExecutable();
  const streamedPrompts: string[] = [];
  const responseText = "UNIMUX_MOCK_OK";
  const api = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    if (request.method !== "POST" || !request.url?.startsWith("/v1/messages")) {
      response.writeHead(404).end();
      return;
    }
    if (request.url.startsWith("/v1/messages/count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 5 }));
      return;
    }
    const { stream, model, messages } = JSON.parse(Buffer.concat(body).toString()) as {
      stream?: boolean; model: string; messages: unknown;
    };
    const message = {
      id: `msg_unimux_fixture_${streamedPrompts.length + 1}`, type: "message", role: "assistant", model,
      stop_reason: null, stop_sequence: null, content: [], usage: { input_tokens: 5, output_tokens: 1 },
    };
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ...message, content: [{ type: "text", text: responseText }], stop_reason: "end_turn",
      }));
      return;
    }
    streamedPrompts.push(JSON.stringify(messages));
    // Anthropic Messages streaming format, including separate text deltas and the terminal stop reason.
    const events = [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "UNIMUX_" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "MOCK_OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });

  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address === "object");
  return { api, executable, streamedPrompts, responseText, url: `http://127.0.0.1:${address.port}` };
}
