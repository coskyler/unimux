import { readConfig } from "./config.js";
import { startDaemon } from "./daemon.js";

try {
  const daemon = await startDaemon(readConfig(), []);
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
