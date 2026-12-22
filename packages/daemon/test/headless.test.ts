import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readConfig, readHeadlessConfig, tailnetPort } from "../src/config.js";
import { startDaemon } from "../src/daemon.js";
import { configureService } from "../src/hosts/systemd.js";
import { device, TestTailnet } from "./fixtures/tailnet.js";

test("headless commands use the release network and never inherit desktop state or browser access", async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-headless-"));
  const desktop = join(root, "desktop");
  const env = { ...process.env, XDG_STATE_HOME: root, LOCALAPPDATA: root, UNIMUX_DATA_DIR: desktop,
    UNIMUX_PORT: "12345", UNIMUX_ORIGIN: "https://example.com" };
  const config = readHeadlessConfig(env);
  assert.deepEqual(config, { dataDir: join(root, "app.unimux.host"), port: 0 });
  assert.equal(readConfig(env).dataDir, desktop);
  assert.equal(tailnetPort(true), 46897);
  assert.equal(tailnetPort(false), 46898);
  const network = new TestTailnet(await device("Build server"), []);
  const server = await startDaemon({ ...config, tailnet: network }, []);
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const entry = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const run = async (...args: string[]) => (await promisify(execFile)(process.execPath, [entry, "--headless", ...args], { env })).stdout;
  assert.match(await run("--help"), /start.*install.*status/);
  assert.match(await run("status"), /Tailscale off/i);
  assert.match(await run("on"), /Build server.*sharing/i);
  assert.match(await run("status"), /Build server.*sharing/i);
  assert.match(await run("off"), /Tailscale off/i);
  assert.match(await run("status"), /Tailscale off/i);
  assert.match(await run("on"), /Build server.*sharing/i);
  await assert.rejects(run("unexpected"), /Usage/);
  await assert.rejects(readFile(join(desktop, "hosts.json")), { code: "ENOENT" });
});

test("the Linux user service quotes the installed paths, preserves PATH and never captures credentials", async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: root, XDG_STATE_HOME: "/data files", PATH: "/custom/bin:/usr/bin",
    UNIMUX_CODEX_PATH: "/custom/bin/codex", UNIMUX_DATA_DIR: "/unrelated", TOKEN: "secret" };
  const file = join(root, "systemd", "user", "unimux-host.service");
  const commands: string[][] = [];
  const configure = (enabled: boolean) => configureService(enabled, {
    env, node: "/opt/Node 24/bin/node", entry: '/src/100% $stable/"quoted"/main.js',
    systemctl: async (...args: string[]) => { commands.push(args); },
  });
  await configure(true);
  const unit = await readFile(file, "utf8");
  assert.ok(unit.includes(String.raw`ExecStart="/opt/Node 24/bin/node" "/src/100%% $$stable/\"quoted\"/main.js" --headless start`));
  assert.match(unit, /WantedBy=default.target/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /PATH=\/custom\/bin:\/usr\/bin/);
  assert.match(unit, /XDG_STATE_HOME=\/data files/);
  assert.match(unit, /UNIMUX_CODEX_PATH=\/custom\/bin\/codex/);
  assert.doesNotMatch(unit, /unrelated|secret|UNIMUX_DATA_DIR/);
  assert.deepEqual(commands.splice(0), [["daemon-reload"], ["enable", "--now", "unimux-host.service"]]);
  env.UNIMUX_CODEX_PATH = "/new/codex";
  await configure(true);
  assert.match(await readFile(file, "utf8"), /UNIMUX_CODEX_PATH=\/new\/codex/);
  commands.length = 0;
  await configure(false);
  assert.deepEqual(commands.splice(0), [["disable", "--now", "unimux-host.service"], ["daemon-reload"]]);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await writeFile(file, "user-written service");
  for (const enabled of [true, false]) await assert.rejects(configure(enabled), /already exists|unmanaged/);
  assert.equal(await readFile(file, "utf8"), "user-written service");
  assert.deepEqual(commands, []);
});

test("headless enrollment waits for device approval before sharing and logout forgets the grant", { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "unimux-enroll-"));
  const env = { ...process.env, XDG_STATE_HOME: root, LOCALAPPDATA: root };
  const config = readHeadlessConfig(env);
  const network = new TestTailnet(await device("Build server"), []);
  network.state = "signIn";
  const server = await startDaemon({ ...config, tailnet: network }, []);
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const entry = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const run = (action: string) => promisify(execFile)(process.execPath, [entry, "--headless", action], { env, timeout: 10000 });
  const pending = run("on");
  const link = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<void>();
  let output = "";
  pending.child.stdout!.on("data", data => {
    output += data;
    if (output.includes("https://login.tailscale.com/a/test")) link.resolve();
    if (output.includes("approve")) approval.resolve();
  });
  await Promise.race([link.promise, pending.then(() => assert.fail("on finished without login"))]);
  assert.match((await run("status")).stdout, /sign in/i);
  network.state = "approval";
  network.changed();
  await Promise.race([approval.promise, pending.then(() => assert.fail("on finished before approval"))]);
  assert.match((await run("status")).stdout, /approval/i);
  network.state = "connected";
  network.changed();
  assert.match((await pending).stdout, /Build server.*sharing/);
  assert.match((await run("logout")).stdout, /Tailscale off/);
  assert.equal(network.state, "signIn");
  assert.equal(network.closed, true);
});
