import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { connect, connectTo } from "./client.js";

const [, , role, ipv4, ipv6, previousSession] = process.argv;
const discovery = JSON.parse(await readFile("/home/node/.local/state/app.unimux.host/discovery.json", "utf8"));
const local = await connect(discovery);
const { peers } = await local.rpc("hosts.refresh");
const response = await fetch("http://" + ipv4 + ":46897/host", { signal: AbortSignal.timeout(8000) });
if (role === "other") {
  assert.equal(response.status, 403);
  assert.deepEqual(peers, []);
  local.close();
} else {
  assert.equal(response.status, 200);
  const { id: hostId, version } = await response.json();
  assert.deepEqual(peers.map(p => [p.name, p.id, p.online]), [["server", hostId, true]]);
  const peer = await connect(discovery, hostId);
  const direct = await connectTo("ws://[" + ipv6 + "]:46897/rpc", { hostId, version });
  assert.equal((await peer.rpc("directory.list")).path, "/home/node");
  assert.equal((await direct.rpc("directory.list")).path, "/home/node");
  assert.deepEqual(await local.rpc("sessions.list"), []);
  await assert.rejects(peer.rpc("hosts.update", { sharing: false }), /Unknown method/);
  await assert.rejects(peer.rpc("daemon.shutdownForUpdate"), /Unknown method/);

  const sessionId = previousSession || crypto.randomUUID();
  if (!previousSession) {
    await peer.rpc("session.create", { loginId: "codex", sessionId, cwd: "/home/node", model: "fixture" });
    await direct.rpc("session.subscribe", { sessionId });
    const prompt = { sessionId, clientMessageId: crypto.randomUUID(), text: "inspect settings" };
    const sent = await peer.rpc("session.send", prompt);
    const output = await direct.event(e => e.type === "message.assistant");
    assert.equal(JSON.parse(output.text).callerSessionId, sessionId);
    assert.deepEqual(await direct.rpc("session.send", prompt), sent);
  }
  const snapshot = await peer.rpc("session.subscribe", { sessionId });
  assert.equal(snapshot.timeline.filter(i => i.type === "message.user").length, 1);
  const { url } = await peer.rpc("session.file.url", { sessionId, source: "example.txt" });
  const file = await fetch(url, { headers: { range: "bytes=0-4" } });
  assert.equal(file.status, 206);
  assert.equal(await file.text(), "bytes");
  direct.close();
  peer.close();
  local.close();
  console.log(sessionId);
}
