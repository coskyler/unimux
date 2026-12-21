import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { PROTOCOL_VERSION, type DesktopCommand, type DesktopRequest, type HostCatalog, type SessionSnapshot, type SessionSummary } from "@unimux/daemon-protocol";
import type { Provider } from "../src/services/agent/providers/types.js";
import { SourceExports } from "../src/services/git/exports.js";
import { paired } from "./fixtures/paired.js";

function provider(name: string): Provider {
  return {
    id: "fake", name,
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
  };
}

test("discover eligible daemons automatically, retaining offline identities and separating incoming access", async t => {
  const { desktop, server } = await paired(t, provider);
  const updates: string[] = [];
  desktop.local.socket.on("message", frame => { if (String(frame).includes("hosts.changed")) updates.push(String(frame)); });
  const view = await desktop.refresh();
  assert.deepEqual(view.peers, [{ ...(await server.refresh()).local, online: true }]);
  assert.equal(updates.length, 1);
  await desktop.refresh();
  assert.equal(updates.length, 1);
  await desktop.local.rpc("hosts.update", { sharing: false });
  const client = await desktop.dial(server.id);
  assert.equal((await client.rpc<{ name: string }[]>("logins.list"))[0]?.name, "Server");
  const closed = once(client.socket, "close");
  server.tailnet.self.online = false;
  const offline = await desktop.refresh();
  await closed;
  assert.equal(offline.peers[0]?.id, server.id);
  assert.equal(offline.peers[0]?.online, false);
  await assert.rejects(desktop.dial(server.id), /offline|unavailable/i);
  server.tailnet.self.online = true;
  server.tailnet.self.name = "Renamed";
  const back = await desktop.refresh();
  assert.equal(back.peers[0]?.name, "Renamed");
  assert.equal(back.peers[0]?.id, server.id);
  (await desktop.dial(server.id)).close();
  await assert.rejects(desktop.dial(randomUUID()), /offline|unavailable/i);
  assert.equal((await desktop.local.rpc<HostCatalog>("hosts.list")).sharing, false);
});

test("identical login, session, message and timeline IDs stay on their host across reconnect and large transfers", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const remote = await desktop.dial(server.id);
  const sessionId = "same";
  const large = "large😀".repeat(135_000);
  const prompt = { sessionId, clientMessageId: "same", text: large };
  for (const [client, cwd] of [[desktop.local, desktop.dataDir], [remote, server.dataDir]] as const) {
    const session = await client.rpc<SessionSummary>("session.create", { loginId: "fake", sessionId, cwd });
    assert.equal(session.cwd, cwd);
    await client.rpc("session.subscribe", { sessionId });
  }
  await desktop.local.rpc("session.send", { ...prompt, text: "local" });
  const admitted = await remote.rpc("session.send", prompt);
  remote.close();
  const again = await desktop.dial(server.id);
  assert.deepEqual(await again.rpc("session.send", prompt), admitted);
  const state = await again.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(state.session.cwd, server.dataDir);
  assert.equal(state.timeline.filter(e => e.type === "message.user").length, 1);
  assert.equal((await server.local.rpc<SessionSummary[]>("sessions.list"))[0]?.cwd, server.dataDir);
  assert.equal((await desktop.local.rpc<SessionSummary[]>("sessions.list"))[0]?.cwd, desktop.dataDir);
  assert.ok(!desktop.local.events.some(e => JSON.stringify(e).includes("large😀")));
  await assert.rejects(again.rpc("hosts.list"), /Unknown method/);
  await assert.rejects(again.rpc("daemon.shutdownForUpdate"), /Unknown method/);
});

test("only signed media is streamed back through loopback with ranges, downloads and a local widget sandbox", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const remote = await desktop.dial(server.id);
  const { id: sessionId } = await remote.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: server.dataDir });
  await writeFile(join(server.dataDir, "file.txt"), "remote content");
  await writeFile(join(desktop.dataDir, "file.txt"), "local content");
  const { url } = await remote.rpc<{ url: string }>("session.file.url", { sessionId, source: "file.txt" });
  const origin = new URL(desktop.daemon.discovery.url.replace("ws:", "http:")).origin;
  assert.equal(new URL(url).origin, origin);
  assert.equal(await (await fetch(url)).text(), "remote content");
  const range = await fetch(url, { headers: { Range: "bytes=2-4" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 2-4/14");
  assert.equal(await range.text(), "mot");
  assert.equal((await fetch(url, { method: "HEAD" })).headers.get("content-length"), "14");
  assert.match((await fetch(url + "?download")).headers.get("content-disposition")!, /attachment.*file.txt/);
  assert.equal((await fetch(url + "0")).status, 404);
  assert.equal((await fetch(url.replace(/\/media\/.+/, "/host"))).status, 404);
  const widget = await remote.rpc<{ url: string }>("html.preview.url", {});
  assert.equal(new URL(widget.url).origin, origin);
  assert.match((await fetch(widget.url)).headers.get("content-security-policy")!, /script-src/);
  await server.local.rpc("hosts.update", { sharing: false });
  assert.ok(!(await fetch(url)).ok);
});

test("cached metadata never redirects a saved tab to another daemon after address reuse or WhoIs failure", async t => {
  const { desktop, server, open } = await paired(t, provider);
  await desktop.refresh();
  desktop.tailnet.trusted = false;
  await assert.rejects(desktop.dial(server.id), /unavailable|identity|offline/i);
  desktop.tailnet.trusted = true;
  await server.daemon.close();
  server.tailnet.self.name = "Replacement";
  const replacement = await open(server.tailnet);
  assert.notEqual(server.id, replacement.id);
  await assert.rejects(desktop.dial(server.id), /identity|unavailable|Authentication/i);
  const { peers } = await desktop.refresh();
  assert.equal(peers[0]?.id, replacement.id);
  assert.equal(peers[0]?.version, PROTOCOL_VERSION);
  await assert.rejects(desktop.dial(server.id), /unavailable|offline/i);
});

test("a re-enrolled device supersedes an offline record for the same daemon", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const previous = server.tailnet.self;
  const replacement = { ...previous, id: "re-enrolled", name: "New name" };
  desktop.tailnet.peers = [{ ...previous, online: false }, replacement];
  const { peers } = await desktop.refresh();
  assert.deepEqual(peers.map(p => [p.id, p.name, p.online]), [[server.id, "New name", true]]);
  (await desktop.dial(server.id)).close();
});

test("two live devices advertising one daemon ID suspend existing and new connections until unambiguous", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const first = await desktop.dial(server.id);
  const closed = once(first.socket, "close", { signal: AbortSignal.timeout(3000) });
  desktop.tailnet.peers.push({ ...server.tailnet.self, id: "copy" });
  const conflict = await desktop.refresh();
  assert.match(conflict.issue ?? "", /same.*identity/i);
  assert.deepEqual(conflict.peers, []);
  await closed;
  await assert.rejects(desktop.dial(server.id), /offline|unavailable/i);
  desktop.tailnet.peers.pop();
  assert.equal((await desktop.refresh()).issue, undefined);
  (await desktop.dial(server.id)).close();
});

test("a clone of the local data directory is never offered as a separate destination", async t => {
  const { desktop, server, open } = await paired(t, provider);
  await server.daemon.close();
  await writeFile(join(server.dataDir, "hosts.json"), JSON.stringify({ id: desktop.id, enabled: true }));
  await open(server.tailnet);
  const catalog = await desktop.refresh();
  assert.match(catalog.issue ?? "", /same.*identity/i);
  assert.deepEqual(catalog.peers, []);
});

test("IPv6-only peers use a matching source address and bracketed HTTP authorities", async t => {
  const { desktop, server } = await paired(t, provider, "::1");
  assert.equal((await desktop.refresh()).peers[0]?.id, server.id);
  const remote = await desktop.dial(server.id);
  assert.equal((await remote.rpc<{ name: string }[]>("logins.list"))[0]?.name, "Server");
});

test("a second address coming online after restart keeps a verified peer channel alive", async t => {
  const { desktop, server } = await paired(t, provider, "::1");
  await desktop.refresh();
  const remote = await desktop.dial(server.id);
  const v4 = createServer((_request, response) => {
    response.end(JSON.stringify({ id: server.id, version: PROTOCOL_VERSION, homeDirectory: server.dataDir }));
  });
  v4.listen(server.tailnet.self.port, "127.0.0.1");
  await once(v4, "listening");
  t.after(() => { v4.close(); });
  desktop.tailnet.self.addresses.push("127.0.0.1");
  server.tailnet.self.addresses.unshift("127.0.0.1");
  assert.equal((await desktop.refresh()).peers[0]?.id, server.id);
  assert.deepEqual(await remote.rpc("sessions.list"), []);
});

test("incompatible daemons are visible but cannot accept sessions", async t => {
  const { desktop, server } = await paired(t, provider);
  await server.daemon.close();
  const old = createServer((req, res) => {
    assert.equal(req.url, "/host");
    res.end(JSON.stringify({ id: server.id, homeDirectory: "/home/test", version: PROTOCOL_VERSION - 1 }));
  });
  old.listen(server.tailnet.self.port, "127.0.0.1");
  await once(old, "listening");
  t.after(() => { old.close(); });
  assert.equal((await desktop.refresh()).peers[0]?.version, PROTOCOL_VERSION - 1);
  await assert.rejects(desktop.dial(server.id), /protocol version/);
});

test("a device joining after startup is announced to existing desktop connections", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { desktop, server } = await paired(t, provider);
  const changed = once(desktop.local.socket, "message", { signal: AbortSignal.timeout(3000) });
  t.mock.timers.tick(15_000);
  const [update] = await changed;
  assert.equal(JSON.parse(String(update)).method, "hosts.changed");
  const catalog = await desktop.local.rpc<HostCatalog>("hosts.list");
  assert.equal(catalog.peers[0]?.id, server.id);
  assert.equal(catalog.peers[0]?.online, true);
});

test("a lost receipt and restart recover the same turn on the original host", async t => {
  const { desktop, server, open } = await paired(t, provider);
  await desktop.refresh();
  const client = await desktop.dial(server.id);
  const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: server.dataDir });
  await server.local.rpc("session.subscribe", { sessionId });
  const params = { sessionId, text: "Only once", clientMessageId: randomUUID() };
  client.socket.send(JSON.stringify({ jsonrpc: "2.0", id: "lost", method: "session.send", params }));
  const completed = await server.local.event(event => event.type === "session.status" && event.outcome === "completed");
  assert.equal(completed.type, "session.status");
  client.close();
  await server.daemon.close();
  const restarted = await open(server.tailnet);
  assert.equal(restarted.id, server.id);
  await desktop.refresh();
  const resumed = await desktop.dial(server.id);
  assert.deepEqual(await resumed.rpc("session.send", params), { turnId: completed.turnId });
  const snapshot = await resumed.rpc<SessionSnapshot>("session.subscribe", { sessionId });
  assert.equal(snapshot.timeline.filter(event => event.type === "message.user").length, 1);
  assert.deepEqual(await desktop.local.rpc("sessions.list"), []);
});

test("a headless agent can target only the desktop observing its own session", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const peer = await desktop.dial(server.id);
  const calls: DesktopCommand[] = [];
  let observed = true;
  peer.socket.on("message", data => {
    const packet = JSON.parse(data.toString());
    if (packet.method !== "desktop.request") return;
    const { id, command } = packet.params as DesktopRequest;
    calls.push(command);
    const result = command.kind === "inspect" ? {
      workspaces: [{ id: "here", window: "at-home", name: "Projects", layout: { split: "horizontal", children: [
        { pane: "here/1", tabs: [{ id: "agent", title: "Chat", caller: observed }] },
        { pane: "here/2", tabs: [] },
      ] } }],
    } : { opened: { workspace: "here", window: "at-home", pane: command.pane, tab: "source" } };
    void peer.rpc("desktop.reply", { id, result });
  });
  const { id: sessionId } = await peer.rpc<SessionSummary>("session.create", { loginId: "fake", cwd: server.dataDir });
  await peer.rpc("desktop.host", { enabled: true });
  await assert.rejects(peer.rpc("desktop.tree", { all: true }), /Unknown method/);
  await assert.rejects(peer.rpc("desktop.open", {}), /Unknown method/);
  await assert.rejects(server.local.rpc("desktop.identify", { sessionId }), /desktop app first/);
  await peer.rpc("session.subscribe", { sessionId });
  await assert.rejects(server.local.rpc("desktop.tree", { all: true }), /desktop app first/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await server.local.rpc("desktop.identify", { sessionId }), [
    { workspace: "here", window: "at-home", pane: "here/1", tab: "agent" },
  ]);
  assert.deepEqual(calls[0], { kind: "inspect", sessionId });
  const launch = { kind: "source", options: { cwd: server.dataDir, title: "Changes" } };
  const params = { sessionId, launch, placement: "right" };
  for (const pane of [undefined, "here/2"]) {
    const opened = await server.local.rpc("desktop.open", { ...params, pane });
    assert.deepEqual(opened, { workspace: "here", window: "at-home", pane: pane ?? "here/1", tab: "source" });
    const command = calls.at(-1)!;
    assert.ok(command.kind === "open");
    assert.equal(command.caller?.sessionId, sessionId);
    assert.equal(command.caller?.tab, "agent");
  }
  observed = false;
  assert.deepEqual(await server.local.rpc("desktop.tree", { sessionId, all: true }), []);
  await assert.rejects(server.local.rpc("desktop.open", { ...params, pane: "here/1" }), /not open/);
  await peer.rpc("session.unsubscribe", { sessionId });
  await assert.rejects(server.local.rpc("desktop.identify", { sessionId }), /desktop app first/);
  assert.equal(calls.filter(command => command.kind === "open").length, 2);
});

test("external source opens stream once to the requesting desktop and respect Git sides and handle lifetime", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  const peer = await desktop.dial(server.id);
  const cwd = server.dataDir;
  const path = "book.pdf";
  execFileSync("git", ["init", "-q"], { cwd });
  const before = Buffer.alloc(2 * 1024 * 1024, 0);
  const after = Buffer.from("%PDF\0updated");
  await writeFile(join(cwd, path), before);
  execFileSync("git", ["add", path], { cwd });
  await writeFile(join(cwd, path), after);
  const opened: string[] = [];
  const local = new SourceExports(async file => { opened.push(file); });
  t.after(() => local.close());
  const open = SourceExports.prototype.open;
  t.mock.method(SourceExports.prototype, "open", open.bind(local));
  const { handle } = await peer.rpc<{ handle: string }>("git.open", { cwd, diff: { from: "index", to: "workingTree" } });
  const grant = (side: "from" | "to") => peer.rpc<{ ticket: string }>("git.export", { handle, path, side });
  const redeem = (ticket: string, hostId = server.id) => desktop.local.rpc("git.external", { hostId, ticket, path });
  const from = await grant("from");
  assert.equal(opened.length, 0);
  await assert.rejects(peer.rpc("git.external", { handle, path, side: "to" }), /Unknown method/);
  await assert.rejects(redeem(from.ticket, randomUUID()), /unavailable|offline/i);
  await redeem(from.ticket);
  assert.deepEqual(await readFile(opened[0]!), before);
  await assert.rejects(redeem(from.ticket), /expired|unavailable/i);
  await redeem((await grant("to")).ticket);
  assert.deepEqual(await readFile(opened[1]!), after);
  const stale = await grant("to");
  await peer.rpc("git.close", { handle });
  await assert.rejects(redeem(stale.ticket), /expired|unavailable/i);
  assert.equal(opened.length, 2);
});

test("global off disconnects both directions and clears routes without affecting local work", async t => {
  const { desktop, server } = await paired(t, provider);
  await desktop.refresh();
  await server.refresh();
  const outgoing = await desktop.dial(server.id);
  const incoming = await server.dial(desktop.id);
  const closed = [outgoing, incoming].map(c => once(c.socket, "close", { signal: AbortSignal.timeout(3000) }));
  await desktop.local.rpc("hosts.update", { enabled: false });
  await Promise.all(closed);
  const dial = t.mock.method(desktop.tailnet, "dial");
  assert.deepEqual((await desktop.refresh()).peers, []);
  await assert.rejects(desktop.dial(server.id), /offline|unavailable/i);
  assert.equal(dial.mock.callCount(), 0);
  assert.deepEqual(await desktop.local.rpc("sessions.list"), []);
  await desktop.local.rpc("hosts.update", { enabled: true });
  (await desktop.dial(server.id)).close();
  (await server.dial(desktop.id)).close();
});
