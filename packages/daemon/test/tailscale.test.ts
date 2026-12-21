import assert from "node:assert/strict";
import test from "node:test";
import { tailscale } from "../src/hosts/tailscale.js";

const self = { ID: "self", HostName: "local", UserID: 42, Online: true, TailscaleIPs: ["100.67.8.9"] };
const peer = { ...self, ID: "peer", HostName: "server", TailscaleIPs: ["100.80.8.9", "fd7a:115c:a1e0::88"] };
const status = { BackendState: "Running", Self: self, Peer: { key: peer } };
const identity = { Node: { StableID: "peer", User: 42, MachineAuthorized: true }, UserProfile: { ID: 42 } };
const port = 43219;

test("only personal Tailscale peers and Tailscale interface addresses are eligible", async () => {
  const snapshot = await tailscale(port, async args => {
    assert.deepEqual(args, ["status", "--json"]);
    return { ...status, Peer: {
      ...status.Peer, self,
      shared: { ...peer, ID: "share", AltSharerUserID: 41 },
      tag: { ...peer, ID: "tagged", Tags: ["tag:server"] },
      other: { ...peer, ID: "other", UserID: 21 },
      expired: { ...peer, ID: "expired", Expired: true },
      local: { ...peer, ID: "local", TailscaleIPs: ["192.168.1.10", "0.0.0.0", "127.0.0.1", "::1", "::", "100.128.0.1", "100.63.1.2"] },
      ipv6: { ...peer, ID: "v6", HostName: "ipv6", TailscaleIPs: ["fd7a:115c:a1e0::44", "fd7a:115c:a1e1::44"] },
      idle: { ...peer, ID: "idle", HostName: "off", Online: false, TailscaleIPs: ["100.64.0.2", "10.0.0.1"] },
    } };
  }).status();
  assert.deepEqual(snapshot.self, { id: "self", name: "local", userId: 42, online: true, addresses: ["100.67.8.9"], port });
  assert.deepEqual(snapshot.peers, [
    { id: "peer", name: "server", userId: 42, online: true, addresses: peer.TailscaleIPs, port },
    { id: "v6", name: "ipv6", userId: 42, online: true, addresses: ["fd7a:115c:a1e0::44"], port },
    { id: "idle", name: "off", userId: 42, online: false, addresses: ["100.64.0.2"], port },
  ]);
  assert.deepEqual((await tailscale(port, async () => ({...status, Peer: null})).status()).peers, []);
});

test("the picker uses Tailscale machine names and distinguishes duplicate OS names without DNS", async () => {
  const { self: local, peers } = await tailscale(port, async () => ({
    ...status, Self: { ...self, HostName: "MacBook", DNSName: "laptop.private.ts.net." },
    Peer: {
      office: { ...peer, HostName: "MacBook", DNSName: "work.private.ts.net." },
      a: { ...peer, ID: "a", HostName: "Server", TailscaleIPs: ["100.64.0.4"] },
      b: { ...peer, ID: "b", HostName: "server", TailscaleIPs: ["100.64.0.5"] },
    },
  })).status();
  assert.equal(local.name, "laptop");
  assert.deepEqual(peers.map(p => p.name), ["work", "Server (100.64.0.4)", "server (100.64.0.5)"]);
});

test("Tailscale account changes, signed-out states and malformed identity fail closed", async () => {
  for (const response of [null, {}, { ...status, BackendState: "NeedsLogin" },
    ...[{ UserID: 0 }, { UserID: null }, { ID: "" }, { Tags: ["tag:shared"] }, { Online: false },
      { TailscaleIPs: ["192.168.0.2"] }].map(fields => ({ ...status, Self: { ...self, ...fields } }))]) {
    await assert.rejects(tailscale(port, async () => response).status(), /Tailscale/);
  }
  const failed = tailscale(port, async () => { throw new Error("Private CLI output"); });
  await assert.rejects(failed.status(), error => error instanceof Error && !error.message.includes("Private"));
});

test("WhoIs must confirm the expected user and stable node at the actual socket address", async () => {
  const { peers: [expected] } = await tailscale(port, async () => status).status();
  const check = (response: unknown) => tailscale(port, async args => {
    assert.deepEqual(args, ["whois", "--json", "100.80.8.9"]);
    return response;
  }).verify(expected!, "100.80.8.9");
  assert.equal(await check(identity), true);
  assert.equal(await check({ ...identity, Node: { StableID: "peer", User: 42 } }), true);
  for (const value of [null, {}, { ...identity, UserProfile: { ID: 20 } },
    ...[{ User: 20 }, { StableID: "new" }, { Tags: ["tag:shared"] }, { MachineAuthorized: false }, { Expired: true }]
      .map(fields => ({ ...identity, Node: { ...identity.Node, ...fields } }))]) {
    assert.equal(await check(value), false);
  }
  assert.equal(await tailscale(port, async () => identity).verify(expected!, "100.64.0.5"), false);
  assert.equal(await tailscale(port, async () => { throw new Error(); }).verify(expected!, "100.80.8.9"), false);
});

test("parallel media requests share an in-flight WhoIs without caching stale answers", async () => {
  const { peers: [expected] } = await tailscale(port, async () => status).status();
  let checks = 0;
  const network = tailscale(port, async () => ++checks === 1 ? identity : null);
  const verified = await Promise.all(Array.from({length: 32}, () => network.verify(expected!, "100.80.8.9")));
  assert.equal(checks, 1);
  assert.ok(verified.every(Boolean));
  assert.equal(await network.verify(expected!, "100.80.8.9"), false);
  assert.equal(checks, 2);
});

test("an aborted WhoIs cannot authenticate a device after re-enabling Tailscale", async () => {
  const { peers: [expected] } = await tailscale(port, async () => status).status();
  const first = new AbortController();
  const finish = Promise.withResolvers<void>();
  let checks = 0;
  const network = tailscale(port, async (_, signal) => {
    checks++;
    if (signal !== first.signal) return null;
    await finish.promise;
    return identity;
  });
  const pending = network.verify(expected!, "100.80.8.9", first.signal);
  first.abort();
  const next = network.verify(expected!, "100.80.8.9", new AbortController().signal);
  finish.resolve();
  assert.equal(await pending, false);
  assert.equal(await next, false);
  assert.equal(checks, 2);
});
