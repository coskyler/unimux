// Launched by the tagged Go test with a disposable coordinator and two real helpers.
import assert from "node:assert/strict";
import { once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { daemonRequest } from "../packages/daemon/dist/src/cli/client.js";
import { startDaemon } from "../packages/daemon/dist/src/daemon.js";
import { embedded } from "../packages/daemon/dist/src/hosts/embedded.js";
import { connect } from "../packages/daemon/dist/test/client.js";

const [, , executable, control, relay, root] = process.argv;
assert.ok(root && control.startsWith("http://127.0.0.1:"));
const running = new Set();

async function start(name) {
  const dataDir = join(root, name);
  const tailnet = embedded(dataDir, 46897, [executable, "--embedded-test", control, relay, name]);
  const daemon = await startDaemon({ dataDir, port: 0, tailnet }, [{
    id: "fixture", name,
    async probe() { return { available: true }; },
    async open() {
      return {
        closed: false, async close() {}, async interrupt() {},
        async run(text, turn) {
          turn.update({ type: "message.delta", itemId: "reply", delta: name + ": " + text });
          turn.update({ type: "message.completed", itemId: "reply" });
          return { outcome: "completed" };
        },
      };
    },
  }]);
  running.add(daemon);
  // Exercise the real headless control path, including cold helper startup.
  const rpc = (method, params = {}) => daemonRequest(method, params, dataDir);
  const refresh = () => rpc("hosts.refresh");
  async function wait(ready, automatic = false) {
    const until = Date.now() + (automatic ? 12000 : 24000);
    for (;;) {
      const state = automatic ? await rpc("hosts.list") : await refresh();
      if (ready(state)) return state;
      if (Date.now() > until) assert.fail("Host state did not settle on " + name + " " + JSON.stringify(state));
      await delay(150);
    }
  }
  return { rpc, dataDir, refresh, wait, dial: id => connect(daemon.discovery, id),
    async close() { await daemon.close(); running.delete(daemon); } };
}

async function enroll(host) {
  assert.equal((await host.refresh()).enabled, false);
  await assert.rejects(access(join(host.dataDir, "tailnet")));
  await host.rpc("hosts.update", { enabled: true });
  await host.wait(state => state.connection === "signIn");
  const { url } = await host.rpc("hosts.signIn");
  assert.equal(new URL(url).origin, control);
  assert.equal((await fetch(url, { redirect: "error" })).status, 204);
  const enrolled = await host.wait(state => state.connection === "connected", true);
  assert.equal(enrolled.listening, false);
  return enrolled.local.id;
}

try {
  const desktop = await start("desktop");
  let server = await start("server");
  const serverId = await enroll(server);
  console.log("Enrolled the server.");
  assert.ok((await server.rpc("hosts.update", { sharing: true })).listening);
  console.log("Enabled incoming access on the server.");
  await enroll(desktop);
  const discover = automatic => desktop.wait(s => s.peers.some(p => p.id === serverId && p.online), automatic);
  await discover(true);
  console.log("Enrolled both helpers and discovered the sharing host.");

  const peer = await desktop.dial(serverId);
  for (const method of ["hosts.signIn", "hosts.signOut", "hosts.update", "daemon.shutdownForUpdate"]) {
    await assert.rejects(peer.rpc(method), /Unknown method/);
  }
  assert.deepEqual(await desktop.rpc("sessions.list"), []);
  const sessionId = crypto.randomUUID();
  await writeFile(join(server.dataDir, "example.txt"), "bytes from server");
  await peer.rpc("session.create", { loginId: "fixture", sessionId, cwd: server.dataDir });
  await peer.rpc("session.subscribe", { sessionId });
  const prompt = { sessionId, clientMessageId: crypto.randomUUID(), text: "test😀".repeat(45000) };
  const sent = await peer.rpc("session.send", prompt);
  await peer.event(e => e.type === "session.status" && e.outcome === "completed");
  assert.deepEqual(await peer.rpc("session.send", prompt), sent);
  const { url } = await peer.rpc("session.file.url", { sessionId, source: "example.txt" });
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const file = await fetch(url, { headers: { Range: "bytes=0-4" } });
  assert.equal(file.status, 206);
  assert.equal(await file.text(), "bytes");
  console.log("Verified restricted RPCs, streaming, idempotent retry and signed range reads.");

  const closed = once(peer.socket, "close", { signal: AbortSignal.timeout(8000) });
  const off = await server.rpc("hosts.update", { enabled: false });
  assert.ok(!off.listening && off.sharing);
  await closed;
  await server.close();
  server = await start("server");
  assert.equal((await server.refresh()).enabled, false);
  await server.rpc("hosts.update", { enabled: true });
  await server.wait(s => s.local.id === serverId && s.listening);
  await discover();
  console.log("Restarted the original host and rediscovered its identity.");
  const again = await desktop.dial(serverId);
  const snapshot = await again.rpc("session.subscribe", { sessionId });
  assert.equal(snapshot.timeline.filter(i => i.type === "message.user").length, 1);
  const lost = once(again.socket, "close", { signal: AbortSignal.timeout(8000) });
  assert.equal((await server.rpc("hosts.signOut")).sharing, false);
  await lost;
  for (const name of ["identity", "key"]) await assert.rejects(access(join(server.dataDir, "tailnet", name)));
  console.log("Verified disable, restart, session recovery and sign-out.");
} finally {
  await Promise.all([...running].map(daemon => daemon.close()));
}
