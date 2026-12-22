import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext, type TestOptions } from "node:test";
import { lookup } from "mime-types";
import type { Attachment, HostCatalog } from "@unimux/daemon-protocol";
import { startDaemon } from "../../src/daemon.js";
import type { Discovery } from "../../src/transport/auth.js";
import { connect } from "../client.js";
import { device, TestTailnet } from "./tailnet.js";

type Client = Awaited<ReturnType<typeof connect>>;
interface Fixture {
  remote: boolean;
  startDaemon: typeof startDaemon;
  connect(discovery: Discovery): Promise<Client>;
  control: typeof connect;
  stage(client: Client, path: string): Promise<Attachment>;
}
type Scenario = (t: TestContext, fixture: Fixture) => Promise<void>;

async function upload(client: Client, path: string) {
  const { size } = await stat(path);
  const meta = { uploadId: randomUUID(), name: basename(path), size, mimeType: lookup(path) || "application/octet-stream" };
  let offset = 0;
  for await (const bytes of createReadStream(path, { highWaterMark: 128 * 1024 })) {
    const file = await client.rpc<Attachment | null>("attachment.upload", { ...meta, offset, data: bytes.toString("base64") });
    if (file) return file;
    offset += bytes.length;
  }
  assert.equal(size, 0, "Incomplete upload");
  return client.rpc<Attachment>("attachment.upload", { ...meta, offset, data: "" });
}

// Leave the test's own daemon, providers and recovery directory intact. A second daemon
// plays the role of the desktop, including discovery, authentication and media streaming.
async function remote(t: TestContext): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-test-desktop-"));
  const here = await device("Desktop"), there = await device("Server");
  const desktop = await startDaemon({ dataDir, port: 0, tailnet: new TestTailnet(here, [there]) }, []);
  t.after(async () => {
    await desktop.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const catalog = await connect(desktop.discovery);
  await catalog.rpc("hosts.update", { enabled: true });
  const targets = new WeakMap<Discovery, string>();
  return {
    remote: true,
    async startDaemon(config, providers, timing) {
      const daemon = await startDaemon({ ...config, tailnet: new TestTailnet(there, [here]) }, providers, timing);
      try {
        const local = await connect(daemon.discovery);
        await local.rpc("hosts.update", { enabled: true });
        const { local: identity } = await local.rpc<HostCatalog>("hosts.update", { sharing: true });
        local.close();
        const { peers } = await catalog.rpc<HostCatalog>("hosts.refresh");
        assert.ok(peers.some(peer => peer.online && peer.id === identity.id));
        targets.set(daemon.discovery, identity.id);
        return daemon;
      } catch (error) {
        await daemon.close();
        throw error;
      }
    },
    async connect(discovery) {
      const id = targets.get(discovery);
      assert.ok(id, "Missing remote host");
      return connect(desktop.discovery, id);
    },
    control: connect,
    stage: upload,
  };
}

export function hostTest(name: string, scenario: Scenario): void;
export function hostTest(name: string, options: TestOptions, scenario: Scenario): void;
export function hostTest(name: string, input: Scenario | TestOptions, action?: Scenario) {
  const options = typeof input === "function" ? {} : input;
  const run = typeof input === "function" ? input : action!;
  test(name, options, t => run(t, {
    remote: false, startDaemon, connect, control: connect,
    stage: (client, path) => client.rpc<Attachment>("attachment.stage", { path }),
  }));
  test(name + " [remote]", options, async t => run(t, await remote(t)));
}
