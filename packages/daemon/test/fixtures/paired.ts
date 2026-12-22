import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { HostCatalog } from "@unimux/daemon-protocol";
import { startDaemon } from "../../src/daemon.js";
import type { Provider } from "../../src/services/agent/providers/types.js";
import { connect } from "../client.js";
import { device, TestTailnet } from "./tailnet.js";

export async function paired(t: TestContext, provider: (name: string) => Provider, address?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "unimux-pair-")));
  const a = await device("Desktop", address);
  const b = await device("Server", address);
  const clients = new Set<Awaited<ReturnType<typeof connect>>>();
  const daemons = new Set<Awaited<ReturnType<typeof startDaemon>>>();
  t.after(async () => {
    for (const client of clients) client.close();
    await Promise.all([...daemons].map(d => d.close()));
    await rm(root, { recursive: true, force: true });
  });
  const open = async (tailnet: TestTailnet) => {
    const dataDir = join(root, tailnet.self.name);
    const daemon = await startDaemon({ dataDir, port: 0, tailnet }, [provider(tailnet.self.name)]);
    daemons.add(daemon);
    const dial = async (hostId?: string) => {
      const client = await connect(daemon.discovery, hostId);
      clients.add(client);
      return client;
    };
    const local = await dial();
    const refresh = () => local.rpc<HostCatalog>("hosts.refresh", {});
    await local.rpc("hosts.update", { enabled: true });
    const { local: identity } = await local.rpc<HostCatalog>("hosts.update", { sharing: true });
    return { daemon, tailnet, dataDir, local, refresh, dial, id: identity.id };
  };
  const desktop = await open(new TestTailnet(a, [b]));
  const server = await open(new TestTailnet(b, [a]));
  return { desktop, server, open };
}
