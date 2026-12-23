import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { messageFrames, PROTOCOL_VERSION, type HostCatalog, type LoginStatus, type SessionSummary } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import { connectPeer } from "../src/hosts/client.js";
import { PeerDirectory } from "../src/hosts/peers.js";
import type { Provider } from "../src/services/agent/providers/types.js";
import { connect, connectTo } from "./client.js";
import { device, TestTailnet } from "./fixtures/tailnet.js";

const provider: Provider = {
  id: "fake", name: "Fake",
  async probe() { return { available: true }; },
  async auth() { return { status: "signing_in", browserUrl: "https://example.org/secret" }; },
  async open() { return {
    closed: false, async close() {}, async interrupt() {},
    async run() { return { outcome: "completed" }; },
  }; },
};

test("a desktop chat stays alive during a slow transfer but a fresh advertisement cannot rescue a silent stream", { timeout: 5000 }, async t => {
  const id = randomUUID();
  const node = new TestTailnet(await device("local"), [await device("remote")]);
  const peers = new PeerDirectory(randomUUID());
  node.open(() => {});
  const server = createServer((_req, res) => res.end(JSON.stringify({ id, homeDirectory: "/fixture", version: PROTOCOL_VERSION })));
  const ws = new WebSocketServer({ server, autoPong: false });
  const connected = once(ws, "connection");
  ws.on("connection", socket => socket.once("message", () => socket.send(JSON.stringify({
    jsonrpc: "2.0", id: 0, result: { hostId: id, version: PROTOCOL_VERSION, instanceId: "test" },
  }))));
  t.after(async () => {
    peers.clear();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.close();
    await node.close();
  });
  server.listen(node.peers[0]!.port, "127.0.0.1");
  await once(server, "listening");
  const refresh = async () => peers.refresh(node, await node.status(), t.signal);
  await refresh();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { socket } = await connectPeer(peers, id, 0);
  const [remote] = await connected as [WebSocket];
  const ping = once(remote, "ping");
  t.mock.timers.tick(15_000);
  await ping;
  // The pong can be queued behind an entire snapshot on a slow connection.
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4000);
    assert.equal(socket.readyState, WebSocket.OPEN);
    const received = once(socket, "message");
    remote.send("x".repeat(64 * 1024));
    await received;
  }
  const pong = once(socket, "pong");
  remote.pong();
  await pong;
  t.mock.timers.tick(5000);
  assert.equal(socket.readyState, WebSocket.OPEN);
  const silent = once(remote, "ping");
  t.mock.timers.tick(9000);
  await silent;
  await refresh();
  assert.equal(peers.hosts[0]?.online, true);
  const closed = once(socket, "close");
  t.mock.timers.tick(5000);
  await closed;
  assert.equal(peers.hosts[0]?.online, true);
});

async function host(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-remote-"));
  const tailnet = new TestTailnet(await device("server"), [await device("client")]);
  const start = () => startDaemon({ dataDir, port: 0, tailnet }, [provider]);
  let daemon = await start();
  let local = await connect(daemon.discovery);
  t.after(async () => {
    local.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const refresh = () => local.rpc<HostCatalog>("hosts.refresh");
  await local.rpc("hosts.update", { enabled: true });
  await local.rpc("hosts.update", { sharing: true });
  const { local: { id: hostId }, listening, sharing } = await refresh();
  assert.equal(listening, true);
  assert.equal(sharing, true);
  const origin = "http://127.0.0.1:" + tailnet.self.port;
  const url = origin.replace("http:", "ws:") + "/rpc";
  const hello = { hostId, version: PROTOCOL_VERSION };
  return {
    tailnet, dataDir, local, url, origin, hello, refresh, discovery: daemon.discovery,
    remote: () => connectTo(url, hello),
    async restart() {
      local.close();
      await daemon.close();
      daemon = await start();
      local = await connect(daemon.discovery);
      return local;
    },
  };
}

test("the Tailscale listener verifies identity for discovery, upgrades and signed media", async t => {
  const { origin, url, hello, tailnet, discovery } = await host(t);
  const info = await (await fetch(origin + "/host")).json() as Record<string, unknown>;
  assert.deepEqual(info, { id: hello.hostId, version: PROTOCOL_VERSION, homeDirectory: homedir() });
  await assert.rejects(connectTo(url, hello, "http://example.com"), /403/);
  await assert.rejects(connectTo(url, { ...hello, hostId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa" }), /Authentication/);
  await assert.rejects(connectTo(url, { ...hello, version: PROTOCOL_VERSION - 1 }), /version/);
  await assert.rejects(connectTo(url, { version: PROTOCOL_VERSION, token: discovery.token }), /Authentication/);
  await assert.rejects(connectTo(discovery.url, hello), /Authentication/);
  tailnet.trusted = false;
  await assert.rejects(connectTo(url, hello), /403/);
  for (const path of ["/host", "/html-preview", "/media/unsigned"]) {
    const result = await fetch(origin + path, { headers: { Connection: "close" } });
    assert.equal(result.status, 403);
  }
});

test("a peer reports progress before a queued ping can reach the end of an upload", async t => {
  const server = await host(t);
  const client = await server.remote();
  t.after(client.close);
  const frames = [...messageFrames(JSON.stringify({
    jsonrpc: "2.0", id: 30, method: "logins.list", params: { padding: "x".repeat(150_000) },
  }))];
  const progress = once(client.socket, "pong", { signal: AbortSignal.timeout(2000) });
  client.socket.send(frames.shift()!);
  await progress;
  const response = once(client.socket, "message", { signal: AbortSignal.timeout(2000) });
  for (const frame of frames) client.socket.send(frame);
  assert.equal(JSON.parse(String((await response)[0])).id, 30);
  assert.ok(await client.rpc("logins.list"));
});

test("remote sessions use local accounts without granting account, quota, update or machine controls", async t => {
  const server = await host(t);
  const client = await server.remote();
  t.after(client.close);
  const messages: string[] = [];
  client.socket.on("message", data => messages.push(String(data)));
  const [login] = await client.rpc<LoginStatus[]>("logins.list");
  assert.equal(login?.id, "fake");
  assert.equal(login?.canSignIn, false);
  await server.local.rpc("login.auth", { loginId: "fake", action: "status" });
  for (const method of ["hosts.list", "hosts.refresh", "hosts.update", "daemon.shutdownForUpdate", "logins.create",
    "logins.signOut", "logins.remove", "logins.update", "providers.list", "providers.update", "login.titleModel",
    "login.auth", "login.usage.watch", "login.usage.refresh", "login.usage.reset", "attachment.stage",
    "desktop.identify", "desktop.open", "desktop.tree", "cli.help", "git.external"]) {
    await assert.rejects(client.rpc(method, {}), /Unknown method/, method);
  }
  assert.ok(!messages.some(text => /login.auth.changed|secret/.test(text)));
  const { id } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: server.dataDir });
  await client.rpc("session.subscribe", { sessionId: id });
  await client.rpc("session.send", { sessionId: id, text: "test", clientMessageId: "one" });
  assert.equal((await client.event(event => event.type === "session.status" && event.outcome === "completed")).sessionId, id);
  assert.equal((await server.local.rpc<SessionSummary[]>("sessions.list", {}))[0]?.id, id);
});

test("disabling sharing drops open sockets and survives restart with the same host identity", async t => {
  const server = await host(t);
  const client = await server.remote();
  const closed = once(client.socket, "close");
  await server.local.rpc("hosts.update", { sharing: false });
  await closed;
  assert.equal(client.socket.readyState, WebSocket.CLOSED);
  await assert.rejects(server.remote(), /ECONNREFUSED/);
  const local = await server.restart();
  const state = await server.refresh();
  assert.equal(state.local.id, server.hello.hostId);
  assert.equal(state.sharing, false);
  assert.equal(state.listening, false);
  await local.rpc("hosts.update", { sharing: true });
  (await server.remote()).close();
});

test("global off sends a WebSocket close before tearing down the tailnet", async t => {
  const server = await host(t);
  const client = await server.remote();
  const closed = once(client.socket, "close", { signal: AbortSignal.timeout(3000) });
  await server.local.rpc("hosts.update", { enabled: false });
  const [code] = await closed;
  assert.equal(code, 1001);
});

test("a peer that ignores the close handshake cannot hold the network open", async t => {
  const server = await host(t);
  const client = await server.remote();
  client.socket.pause();
  try {
    const state = await server.local.rpc<HostCatalog>("hosts.update", { enabled: false });
    assert.equal(state.listening, false);
    assert.ok(server.tailnet.closed);
  } finally {
    client.socket.terminate();
  }
});

test("peer removal, reassignment and Tailscale outages retire access without interrupting local sessions", async t => {
  const server = await host(t);
  const first = await server.remote();
  const closed = once(first.socket, "close");
  server.tailnet.peers[0]!.id = "replacement";
  await server.refresh();
  await closed;
  server.tailnet.peers.length = 0;
  await server.refresh();
  await assert.rejects(server.remote(), /403/);
  server.tailnet.connected = false;
  const status = await server.refresh();
  assert.equal(status.listening, false);
  assert.match(status.issue!, /disconnected/);
  assert.deepEqual(await server.local.rpc("sessions.list", {}), []);
  server.tailnet.connected = true;
  server.tailnet.peers.push(await device("back"));
  await server.refresh();
  (await server.remote()).close();
});

test("WhoIs revocation disconnects live sessions even before the peer list changes", async t => {
  const server = await host(t);
  const client = await server.remote();
  const closed = once(client.socket, "close", { signal: AbortSignal.timeout(1500) });
  server.tailnet.trusted = false;
  await server.refresh();
  await closed;
});

test("stalled discovery cannot block local work or the off switch", async t => {
  const server = await host(t);
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = server.tailnet.status.bind(server.tailnet);
  server.tailnet.status = async () => { waiting.resolve(); await resume.promise; return original(); };
  const refresh = server.refresh();
  await waiting.promise;
  try {
    assert.deepEqual(await server.local.rpc("sessions.list", {}), []);
    const disabled = server.local.rpc("hosts.update", { sharing: false });
    const timeout = Promise.withResolvers<void>();
    const timer = setTimeout(() => timeout.reject(new Error("Sharing still enabled")), 1500);
    try {
      await Promise.race([disabled, timeout.promise]);
      await assert.rejects(server.remote(), /ECONNREFUSED/);
    } finally { clearTimeout(timer); }
  } finally {
    resume.resolve();
    await refresh;
  }
});

test("an incoming access grant does not wait for or repeat outgoing discovery", async t => {
  const server = await host(t);
  await server.local.rpc("hosts.update", { sharing: false });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const dial = t.mock.method(server.tailnet, "dial", async () => {
    started.resolve();
    await resume.promise;
    throw new Error("Peer unavailable");
  });
  const scan = server.refresh();
  await started.promise;
  const grant = server.local.rpc<HostCatalog>("hosts.update", { sharing: true });
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Sharing waited for discovery")), 1500);
  try {
    assert.equal((await Promise.race([grant, timeout.promise])).listening, true);
    (await server.remote()).close();
  } finally {
    clearTimeout(timer);
    resume.resolve();
    await Promise.all([scan, grant]);
  }
  assert.equal(dial.mock.callCount(), 1);
});

test("invalid sharing settings leave local access available and network access off", async t => {
  const server = await host(t);
  await writeFile(join(server.dataDir, "hosts.json"), "{");
  const local = await server.restart();
  const state = await server.refresh();
  assert.equal(state.sharing, false);
  assert.equal(state.listening, false);
  assert.match(state.issue!, /hosts.json/);
  assert.deepEqual(await local.rpc("sessions.list"), []);
  await local.rpc("hosts.update", { enabled: true });
  assert.equal((await server.refresh()).issue, undefined);
});

test("storage failures cannot keep incoming access alive or enable a host without saving", async t => {
  const server = await host(t);
  const remote = await server.remote();
  const path = join(server.dataDir, "hosts.json");
  await rm(path);
  await mkdir(path);
  const closed = once(remote.socket, "close");
  const state = await server.local.rpc<{ issue: string; sharing: boolean; listening: boolean }>("hosts.update", { sharing: false });
  assert.equal(state.sharing, false);
  assert.equal(state.listening, false);
  assert.match(state.issue, /save hosts.json/);
  await closed;
  await assert.rejects(server.local.rpc("hosts.update", { sharing: true }), /save hosts.json/);
  assert.equal((await server.refresh()).listening, false);
  await rm(path, { recursive: true });
  assert.equal((await server.refresh()).issue, undefined);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { id: server.hello.hostId, enabled: true, allowRemoteAccess: false });
  await server.restart();
  assert.equal((await server.refresh()).sharing, false);
});

test("switching off during a status check aborts it and discards late discovery across restart", async t => {
  const server = await host(t);
  const waiting = Promise.withResolvers<AbortSignal | undefined>();
  const finish = Promise.withResolvers<void>();
  const original = server.tailnet.status.bind(server.tailnet);
  server.tailnet.status = async (signal?: AbortSignal) => {
    waiting.resolve(signal);
    await finish.promise;
    return original();
  };
  const pending = server.refresh();
  const signal = await waiting.promise;
  try {
    const off = await server.local.rpc<HostCatalog>("hosts.update", { enabled: false });
    assert.equal(signal?.aborted, true);
    assert.equal(off.listening, false);
    await assert.rejects(server.remote(), /ECONNREFUSED/);
  } finally {
    finish.resolve();
    await pending;
  }
  const status = t.mock.method(server.tailnet, "status");
  await server.restart();
  assert.partialDeepStrictEqual(await server.refresh(), { local: { id: server.hello.hostId }, enabled: false, listening: false });
  assert.equal(status.mock.callCount(), 0);
});

test("the global switch can be reversed before the first discovery completes", async t => {
  const server = await host(t);
  await server.local.rpc("hosts.update", { enabled: false });
  const waiting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = server.tailnet.status.bind(server.tailnet);
  server.tailnet.status = async () => { waiting.resolve(); await finish.promise; return original(); };
  const enabling = server.local.rpc<HostCatalog>("hosts.update", { enabled: true });
  await waiting.promise;
  try {
    assert.equal((await server.local.rpc<HostCatalog>("hosts.list")).enabled, true);
    await server.local.rpc("hosts.update", { enabled: false });
  } finally { finish.resolve(); }
  assert.partialDeepStrictEqual(await enabling, { enabled: false, listening: false, peers: [] });
});

test("a global disable still stops discovery when the preference cannot be saved", async t => {
  const server = await host(t);
  const remote = await server.remote();
  const path = join(server.dataDir, "hosts.json");
  await rm(path);
  await mkdir(path);
  const closed = once(remote.socket, "close", { signal: AbortSignal.timeout(3000) });
  const state = await server.local.rpc<HostCatalog>("hosts.update", { enabled: false });
  await closed;
  assert.partialDeepStrictEqual(state, { enabled: false, listening: false, peers: [] });
  assert.match(state.issue!, /save hosts.json/);
  const status = t.mock.method(server.tailnet, "status");
  await assert.rejects(server.local.rpc("hosts.update", { enabled: true }), /save hosts.json/);
  await rm(path, { recursive: true });
  assert.equal((await server.refresh()).issue, undefined);
  await server.restart();
  assert.partialDeepStrictEqual(await server.refresh(), { enabled: false, listening: false });
  assert.equal(status.mock.callCount(), 0);
});

test("incoming access requires an explicit grant and remembers it across restarts", async t => {
  const server = await host(t);
  const id = server.hello.hostId;
  await writeFile(join(server.dataDir, "hosts.json"), JSON.stringify({ id, enabled: true, sharing: true }));
  const local = await server.restart();
  assert.partialDeepStrictEqual(await server.refresh(), { local: { id }, enabled: true, sharing: false, listening: false });
  await assert.rejects(server.remote(), /ECONNREFUSED/);
  await local.rpc("hosts.update", { sharing: true });
  await local.rpc("hosts.update", { enabled: false });
  const next = await server.restart();
  assert.partialDeepStrictEqual(await server.refresh(), { enabled: false, sharing: true, listening: false });
  await next.rpc("hosts.update", { enabled: true });
  (await server.remote()).close();
});

test("a sharing grant belongs to the enrolled device and account", async t => {
  const server = await host(t);
  const remote = await server.remote();
  const closed = once(remote.socket, "close", { signal: AbortSignal.timeout(3000) });
  server.tailnet.self.id = "another-device";
  assert.partialDeepStrictEqual(await server.refresh(), { sharing: false, listening: false });
  await closed;
  const local = await server.restart();
  assert.equal((await server.refresh()).sharing, false);
  await local.rpc("hosts.update", { sharing: true });
  server.tailnet.self.userId = "another-user";
  assert.partialDeepStrictEqual(await server.refresh(), { sharing: false, listening: false });
});

test("local sign-out drops live access, clears the grant and keeps device enrollment separate from the daemon ID", async t => {
  const server = await host(t);
  const remote = await server.remote();
  for (const method of ["hosts.signIn", "hosts.signOut"]) await assert.rejects(remote.rpc(method), /Unknown method/);
  const closed = once(remote.socket, "close", { signal: AbortSignal.timeout(3000) });
  const off = await server.local.rpc<HostCatalog>("hosts.signOut");
  await closed;
  assert.partialDeepStrictEqual(off, { enabled: false, sharing: false, listening: false, peers: [] });
  await assert.rejects(server.local.rpc("hosts.signIn"), /enable|turn on/i);
  await assert.rejects(server.local.rpc("hosts.signOut"), /enable|turn on/i);
  const local = await server.restart();
  const catalog = await local.rpc<HostCatalog>("hosts.update", { enabled: true });
  assert.partialDeepStrictEqual(catalog, { connection: "signIn", local: { id: server.hello.hostId } });
  await assert.rejects(local.rpc("hosts.update", { sharing: true }), /sign in/i);
  const { url } = await local.rpc<{url:string}>("hosts.signIn");
  assert.equal(url, "https://login.tailscale.com/a/test");
  assert.ok(!JSON.stringify(await server.refresh()).includes(url));
  server.tailnet.state = "approval";
  assert.partialDeepStrictEqual(await server.refresh(), { connection: "approval", listening: false });
  server.tailnet.state = "connected";
  assert.partialDeepStrictEqual(await server.refresh(), { connection: "connected", sharing: false, listening: false });
});

test("a restricted device loses its sharing grant and can still sign out", async t => {
  const server = await host(t);
  server.tailnet.state = "restricted";
  const state = await server.refresh();
  assert.partialDeepStrictEqual(state, { connection: "restricted", listening: false, sharing: false, peers: [] });
  await assert.rejects(server.local.rpc("hosts.update", { sharing: true }), /Sign in/);
  assert.equal((await server.local.rpc<HostCatalog>("hosts.signOut")).enabled, false);
});
