import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SessionSummary } from "@unimux/daemon-protocol";
import { readConfig } from "../src/config.js";
import type { Discovery } from "../src/transport/auth.js";
import { connect } from "./client.js";

const provider = process.argv[2];
if (provider !== "codex" && provider !== "claude") throw new Error("Use pnpm smoke codex or pnpm smoke claude");
const discovery = JSON.parse(await readFile(join(readConfig().dataDir, "discovery.json"), "utf8")) as Discovery;
const client = await connect(discovery);
let sessionId: string | undefined;
try {
  ({ id: sessionId } = await client.rpc<SessionSummary>("session.create", {
    loginId: provider, cwd: resolve(process.argv[3] ?? process.cwd()),
  }));
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc<{ turnId: string }>("session.send", {
    sessionId, clientMessageId: randomUUID(), text: "Reply with only UNIMUX_OK. Do not use any tools.",
  });
  const settled = await client.event((event) =>
    event.type === "session.status" && event.turnId === turnId && event.outcome !== undefined, 30_000);
  assert.ok(settled.type === "session.status" && settled.outcome === "completed",
    settled.type === "session.status" ? settled.error ?? "Turn did not complete" : "Turn did not complete");
  const response = client.events.flatMap((event) =>
    event.type === "message.assistant" && event.turnId === turnId ? [event.text] : []).join("");
  assert.match(response, /UNIMUX_OK/);
  console.log(`${provider}: completed a live turn over WebSocket`);
} finally {
  if (sessionId) await client.rpc("session.close", { sessionId }).catch(() => {});
  client.close();
}
