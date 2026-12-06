import { startDaemon } from "../../src/daemon.js";
import type { Provider } from "../../src/services/agent/providers/types.js";

const provider: Provider = {
  id: "fixture",
  name: "Crash fixture",
  async probe() { return { available: true }; },
  async open(config) {
    return {
      closed: false,
      async run(text, turn) {
        if (text === "wait") {
          turn.saveSessionId("native-crash-thread");
          turn.update({ type: "tool.updated", itemId: "done", name: "Completed work", status: "running" });
          turn.update({ type: "tool.updated", itemId: "done", name: "Completed work", status: "completed" });
          turn.update({ type: "tool.updated", itemId: "pending", name: "Interrupted work", status: "running" });
          turn.update({ type: "message.delta", itemId: "partial", delta: "Unfinished" });
          await turn.request({ kind: "approval", title: "Wait here", choices: [{ id: "ok", label: "OK", effect: "allow", scope: "once" }] });
        } else {
          turn.update({ type: "message.delta", itemId: "reply", delta: config.nativeSessionId ?? "new" });
        }
        return { outcome: "completed" };
      },
      async interrupt() {},
      async close() {},
    };
  },
};

const dataDir = process.argv[2];
if (!dataDir) throw new Error("Missing data directory");
const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
process.send?.({ ready: true });
process.on("message", (message) => {
  if (message !== "close") return;
  void daemon.close().finally(() => process.disconnect?.());
});
