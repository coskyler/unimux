import { CliCommands } from "../../cli/catalog.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RequestListener } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { ProviderRegistry } from "./providers/registry.js";
import type { Provider, ProviderDefinition } from "./providers/types.js";
import { SessionManager, type SessionTiming } from "./sessions/manager.js";
import { AttachmentStore } from "./sessions/attachments.js";
import { SessionStore } from "./sessions/store.js";
import { htmlPreviewPage, htmlPreviewPolicy } from "./media/html-preview.js";
import { MediaAccess } from "./media/media.js";
import { createAgentRoutes } from "./routes.js";

export async function openAgentService(dataDir: string, providers: readonly (Provider | ProviderDefinition)[], timing?: SessionTiming) {
  await using startup = new AsyncDisposableStack();
  const instructions = readFileSync(new URL(import.meta.resolve("#agent-instructions")), "utf8").trim();
  const store = new SessionStore(join(dataDir, "sessions.sqlite"));
  startup.defer(() => store.close());
  const registry = new ProviderRegistry(providers, store.logins);
  startup.defer(() => registry.shutdown());
  const manager = new SessionManager(registry, store, timing, new AttachmentStore(join(dataDir, "attachments")), instructions, {
    PATH: [dirname(fileURLToPath(import.meta.resolve("#cli"))), process.env.PATH].filter(Boolean).join(delimiter),
    UNIMUX_DATA_DIR: dataDir,
  });
  startup.defer(() => manager.shutdown());
  const media = new MediaAccess(manager);
  const cli = new CliCommands(id => manager.providerForSession(id).cliOverrides ?? {});
  const routes = createAgentRoutes(manager, registry, media, cli);
  startup.defer(() => routes.close());

  const serve: RequestListener = (request, response) => {
    if (request.method === "GET" && request.url === "/html-preview") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": htmlPreviewPolicy,
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      }).end(htmlPreviewPage);
    } else void media.serve(request, response);
  };

  const resources = startup.move();
  return { cli, connect: routes.connect, serve, close: () => resources.disposeAsync() };
}
