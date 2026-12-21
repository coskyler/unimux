import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HostCatalog } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import { macStart, windowsStart } from "../src/hosts/startup.js";
import { connect, connectTo } from "./client.js";
import { device, TestTailnet } from "./fixtures/tailnet.js";

test("a macOS login agent starts the bundled daemon without the UI and only replaces its own file", async t => {
  const home = await mkdtemp(join(tmpdir(), "unimux-startup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "Library", "LaunchAgents", "app.unimux.release.daemon.plist");
  const options = { home, node: "/Apps & More/runtime/bin/node", entry: "/Apps & More/runtime/dist/src/main.js",
    stateHome: "/path/<A>" };
  await macStart(false, options);
  await macStart(true, options);
  const plist = await readFile(path, "utf8");
  assert.ok(plist.includes("<string>/Apps &amp; More/runtime/bin/node</string>"));
  assert.ok(plist.includes("<string>/Apps &amp; More/runtime/dist/src/main.js</string>"));
  assert.ok(plist.includes("<string>/path/&lt;A&gt;</string>"));
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.doesNotMatch(plist, /--headless|KeepAlive/);
  if (process.platform === "darwin") execFileSync("/usr/bin/plutil", ["-lint", path]);
  await macStart(true, { ...options, node: "/Updated/bin/node" });
  assert.match(await readFile(path, "utf8"), /Updated/);
  await macStart(false, options);
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await writeFile(path, "custom");
  for (const enabled of [true, false]) await assert.rejects(macStart(enabled, options), /unmanaged/);
  assert.equal(await readFile(path, "utf8"), "custom");
});

test("Windows login invokes only the installed background entry point for this user", async () => {
  const calls: string[][] = [];
  const options = { desktop: "C:\\Apps & More\\Unimux.exe", reg: async (...args: string[]) => { calls.push(args); } };
  await windowsStart(true, options);
  const value = ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "app.unimux.release.daemon"];
  assert.deepEqual(calls.splice(0), [["ADD", ...value, "/t", "REG_SZ", "/d", '"' + options.desktop + '" --start-daemon', "/f"]]);
  await windowsStart(false, options);
  assert.deepEqual(calls.splice(0), [["QUERY", ...value], ["DELETE", ...value, "/f"]]);
  await windowsStart(false, { ...options, reg: async () => { throw Object.assign(new Error("missing"), { code: 1 }); } });
  await assert.rejects(windowsStart(false, { ...options, reg: async () => { throw new Error("reg.exe missing"); } }), /reg.exe/);
  for (const desktop of ["", "x".repeat(261), '"invalid"']) {
    await assert.rejects(windowsStart(true, { ...options, desktop }), /path/i);
  }
  assert.equal(calls.length, 0);
});

async function controls(t: TestContext, startup: (enabled: boolean) => Promise<void>, tailnet?: TestTailnet) {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-startup-"));
  const daemon = await startDaemon({ dataDir, port: 0, tailnet, startup }, []);
  const client = await connect(daemon.discovery);
  t.after(async () => {
    client.close();
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const refresh = () => client.rpc<HostCatalog>("hosts.refresh");
  const share = (sharing: boolean) => client.rpc<HostCatalog>("hosts.update", { sharing });
  const enable = (enabled: boolean) => client.rpc<HostCatalog>("hosts.update", { enabled });
  return { refresh, share, enable };
}

async function fixture(t: TestContext, startup: (enabled: boolean) => Promise<void>) {
  const tailnet = new TestTailnet(await device("laptop"), []);
  const { refresh, share, enable } = await controls(t, startup, tailnet);
  await enable(true);
  // Disconnect between granting access to a known device and opening the listener.
  tailnet.connected = false;
  const { local } = await share(true);
  return { refresh, share, tailnet, local };
}

test("login startup follows sharing, waits for Tailscale and survives transient outages", async t => {
  const calls: boolean[] = [];
  const { refresh, share, tailnet } = await fixture(t, async value => { calls.push(value); });
  assert.deepEqual(calls, []);
  tailnet.connected = true;
  assert.equal((await refresh()).listening, true);
  await refresh();
  tailnet.connected = false;
  assert.equal((await refresh()).listening, false);
  assert.deepEqual(calls, [true]);
  await share(false);
  assert.deepEqual(calls, [true, false]);
  tailnet.connected = true;
  assert.equal((await refresh()).sharing, false);
  assert.equal((await share(true)).listening, true);
  assert.deepEqual(calls, [true, false, true]);
});

test("a late registration cannot undo a newer request to disable sharing", async t => {
  const begin = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls: boolean[] = [];
  const { refresh, share, tailnet, local } = await fixture(t, async value => {
    begin.resolve();
    if (value) await finish.promise;
    calls.push(value);
  });
  tailnet.connected = true;
  tailnet.peers.push(await device("client"));
  const first = refresh();
  await begin.promise;
  try {
    const remote = await connectTo("ws://127.0.0.1:" + tailnet.self.port + "/rpc", { hostId: local.id, version: local.version });
    const closed = once(remote.socket, "close", { signal: AbortSignal.timeout(5000) });
    const off = share(false);
    await closed;
    assert.deepEqual(calls, []);
    finish.resolve();
    assert.equal((await off).listening, false);
  } finally { finish.resolve(); }
  await first;
  assert.deepEqual(calls, [true, false]);
});

test("registration errors are visible without breaking sharing and retry on refresh", async t => {
  let failed = true;
  const { refresh, tailnet } = await fixture(t, async () => { if (failed) throw new Error("Permission denied"); });
  tailnet.connected = true;
  const state = await refresh();
  assert.equal(state.listening, true);
  assert.equal(state.issue, undefined);
  assert.match(state.sharingIssue ?? "", /login.*Permission denied/i);
  tailnet.connected = false;
  const offline = await refresh();
  assert.match(offline.issue ?? "", /disconnected/);
  assert.match(offline.sharingIssue ?? "", /login.*Permission denied/i);
  failed = false;
  tailnet.connected = true;
  assert.equal((await refresh()).sharingIssue, undefined);
});

test("a daemon started without Tailscale cannot register or expose network listeners", async t => {
  const calls: boolean[] = [];
  const { share, enable } = await controls(t, async value => { calls.push(value); });
  await assert.rejects(enable(true), /Tailscale.*disabled/);
  await assert.rejects(share(true), /Sign in/);
  const catalog = await share(false);
  assert.equal(catalog.listening, false);
  assert.match(catalog.issue ?? "", /Tailscale.*disabled/);
  assert.deepEqual(calls, []);
});

test("Tailscale is opt-in and neither refresh, timers nor sharing preferences can bypass it", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tailnet = new TestTailnet(await device("laptop"), [await device("desktop")]);
  const status = t.mock.method(tailnet, "status");
  const dial = t.mock.method(tailnet, "dial");
  const open = t.mock.method(tailnet, "open");
  const calls: boolean[] = [];
  const { refresh, share, enable } = await controls(t, async value => { calls.push(value); }, tailnet);
  t.mock.timers.tick(60_000);
  await refresh();
  await share(false);
  await assert.rejects(share(true), /Sign in/);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(status.mock.callCount(), 0);
  assert.equal(dial.mock.callCount(), 0);
  assert.deepEqual(calls, []);
  assert.partialDeepStrictEqual(await refresh(), { enabled: false, sharing: false, listening: false, peers: [] });
  await share(false);
  assert.partialDeepStrictEqual(await enable(true), { enabled: true, sharing: false, listening: false });
  assert.ok(status.mock.callCount() > 0);
  assert.equal((await share(true)).listening, true);
  await enable(false);
  assert.deepEqual(calls, [true, false]);
  const before = status.mock.callCount();
  t.mock.timers.tick(60_000);
  assert.partialDeepStrictEqual(await refresh(), { enabled: false, sharing: true, listening: false, peers: [] });
  assert.equal(status.mock.callCount(), before);
  assert.equal((await enable(true)).listening, true);
  assert.deepEqual(calls, [true, false, true]);
});

test("discovery alone never opens a listener or enables startup until incoming access is granted", async t => {
  const tailnet = new TestTailnet(await device("laptop"), [await device("server")]);
  const calls: boolean[] = [];
  const { refresh, share, enable } = await controls(t, async value => { calls.push(value); }, tailnet);
  assert.partialDeepStrictEqual(await refresh(), { enabled: false, sharing: false, listening: false });
  assert.partialDeepStrictEqual(await enable(true), { enabled: true, sharing: false, listening: false });
  const { local } = await refresh();
  const remote = () => connectTo("ws://127.0.0.1:" + tailnet.self.port + "/rpc", { hostId: local.id, version: local.version });
  await assert.rejects(remote(), /ECONNREFUSED/);
  assert.deepEqual(calls, []);
  assert.equal((await share(true)).listening, true);
  (await remote()).close();
  assert.partialDeepStrictEqual(await enable(false), { enabled: false, sharing: true, listening: false });
  await assert.rejects(remote(), /ECONNREFUSED/);
  assert.equal((await enable(true)).listening, true);
  assert.deepEqual(calls, [true, false, true]);
});
