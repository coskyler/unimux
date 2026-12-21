// A separate home and a real daemon for each machine in the Playwright tests.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../../src/daemon.js";
import { commandAction } from "../../src/services/agent/providers/commands.js";
import { connect } from "../client.js";
import { device, TestTailnet } from "./tailnet.js";

const name = process.argv[2]!;
if (!process.send || process.env.UNIMUX_DATA_DIR !== join(homedir(), ".unimux-test")) throw new Error("Expected an isolated UI fixture");
const tailnet = new TestTailnet(await device(name), []);
let expired = true;
const daemon = await startDaemon({
  dataDir: process.env.UNIMUX_DATA_DIR, port: 0, origin: "http://127.0.0.1:1420", tailnet,
}, [{
  id: "codex", name: name + " login",
  capabilities: { attachments: { nativeMimeTypes: ["image/png"], fileReferences: true } },
  commandActions: [commandAction("freshChat"), commandAction("model")],
  async probe() { return { available: true }; },
  async details() {
    return { models: ["One", "Two"].map(id => ({ id, name: name + " " + id, isDefault: id === "One", options: [] })) };
  },
  async readUsage() {
    return [{ id: "primary", order: 0, label: name + " quota", shortLabel: name, used: name === "Laptop" ? 12 : 54 }];
  },
  async open() {
    return {
      closed: false, async close() {}, async interrupt() {},
      async run(text, turn) {
        if (text === "expired login" && expired) {
          expired = false;
          return { outcome: "failed", errorCode: "authentication_required", error: "Credentials expired" };
        }
        if (text === "work") {
          if (!turn.signal.aborted) await new Promise<void>(resolve => turn.signal.addEventListener("abort", () => resolve(), { once: true }));
          return { outcome: "interrupted" };
        }
        if (text === "confirm") await turn.request({
          kind: "approval", title: "Run here?",
          choices: [{ id: "ok", label: "Allow on " + name, effect: "allow", scope: "once" }],
        });
        const files = await Promise.all((turn.attachments ?? []).map(file => readFile(file.path, "utf8")));
        const reply = [name + " received", text, ...files].join(" ");
        turn.update({ type: "message.delta", itemId: "reply", delta: reply });
        turn.update({ type: "message.completed", itemId: "reply" });
        return { outcome: "completed" };
      },
    };
  },
}]);
const local = await connect(daemon.discovery);
process.once("disconnect", () => {
  local.close();
  void daemon.close();
});
process.on("message", async ({ id, method, params, peers }) => {
  try {
    if (method === "test.connection") {
      tailnet.state = params;
      tailnet.changed();
      process.send!({ id });
      return;
    }
    if (peers) tailnet.peers = peers;
    process.send!({ id, result: await local.rpc(method, params) });
  } catch (error) {
    process.send!({ id, error: String(error) });
  }
});
await local.rpc("hosts.refresh");
process.send({ id: 0, result: { device: tailnet.self, discovery: daemon.discovery } });
