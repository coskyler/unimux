import { embedded } from "./hosts/embedded.js";
import { desktopPath } from "./desktop-path.js";
import { hostCommand } from "./hosts/command.js";
import { desktopStartup } from "./hosts/startup.js";
import { isPackaged, readConfig, readHeadlessConfig, tailnetPort } from "./config.js";
import { startDaemon } from "./daemon.js";
import { claudeDefinition } from "./services/agent/providers/claude/adapter.js";
import { codexDefinition } from "./services/agent/providers/codex/adapter.js";

async function main() {
  const headless = process.argv[2] === "--headless";
  const config = headless ? readHeadlessConfig() : readConfig();
  if (headless && (process.argv[3] !== "start" || process.argv.length !== 4)) {
    return hostCommand(config.dataDir, process.argv.slice(3));
  }
  if (isPackaged && process.platform === "darwin") process.env.PATH = await desktopPath(process.env.PATH ?? "");
  const network = process.env.UNIMUX_DISABLE_TAILSCALE !== "1";
  const daemon = await startDaemon({
    ...config,
    tailnet: network ? embedded(config.dataDir, tailnetPort(isPackaged || headless)) : undefined,
    startup: network && isPackaged && !headless ? desktopStartup : undefined,
  }, [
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
}

try { await main(); }
catch (error) {
  console.error(error);
  process.exitCode = 1;
}
