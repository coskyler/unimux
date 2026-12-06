import { readConfig } from "./config.js";
import { startDaemon } from "./daemon.js";
import { claudeProvider } from "./services/agent/providers/claude/adapter.js";
import { codexProvider } from "./services/agent/providers/codex/adapter.js";

try {
  const daemon = await startDaemon(readConfig(), [claudeProvider(), codexProvider()]);
  console.log(`unimux daemon at ${daemon.discovery.url}\nDiscovery file: ${daemon.discoveryPath}`);
  const stop = () => {
    void daemon.close().catch((error: unknown) => {
      console.error("Shutdown failed:", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
