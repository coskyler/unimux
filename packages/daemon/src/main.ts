import { tailscale } from "./hosts/tailscale.js";
import { desktopPath } from "./desktop-path.js";
import { isPackaged, readConfig } from "./config.js";
import { startDaemon } from "./daemon.js";
import { claudeDefinition } from "./services/agent/providers/claude/adapter.js";
import { codexDefinition } from "./services/agent/providers/codex/adapter.js";

try {
  if (isPackaged && process.platform === "darwin") process.env.PATH = await desktopPath(process.env.PATH ?? "");
  const daemon = await startDaemon({ ...readConfig(), tailnet: tailscale(isPackaged ? 46897 : 46898) }, [
    claudeDefinition, codexDefinition,
  ]);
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
