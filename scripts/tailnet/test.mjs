import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync(join(tmpdir(), "unimux-tailnet-"));
const id = basename(dir).toLowerCase();
const control = id + "-control";
const machines = ["laptop", "server", "other"];
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 45_000, stdio: "pipe" }).trim();
const run = (host, ...args) => docker("exec", "-u", "node", id + "-" + host, ...args);
const headscale = (...args) => JSON.parse(docker("exec", control, "headscale", ...args, "-o", "json"));
const hostCommand = (host, command) => run(host, "node", "dist/src/main.js", "--headless", command);

async function waitFor(check) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { return check(); }
    catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(250);
    }
  }
}

async function start(host) {
  docker("exec", "-d", "-u", "node", id + "-" + host, "node", "dist/src/main.js", "--headless", "start");
  await waitFor(() => hostCommand(host, "status"));
}

function remove(...args) {
  try { docker(...args); } catch { /* Some resources may not have been created. */ }
}

async function test() {
  execFileSync(process.execPath, [process.env.npm_execpath, "--config.inject-workspace-packages=true",
    "--config.node-linker=hoisted", "--filter", "@unimux/daemon", "deploy", "--prod", "--no-optional",
    join(dir, "runtime")], { stdio: "inherit" });
  for (const file of ["Dockerfile", "config.yaml", "check.mjs"]) copyFileSync(join(import.meta.dirname, file), join(dir, file));
  for (const file of ["client.js", "fixtures/fake-codex.js"]) copyFileSync(join("packages/daemon/dist/test", file), join(dir, basename(file)));
  for (const args of [["--target", "control", "-t", control], ["-t", id]]) {
    execFileSync("docker", ["build", ...args, dir], { stdio: "inherit" });
  }
  docker("network", "create", "--internal", id);
  docker("run", "-d", "--rm", "--network", id, "--name", control, "--network-alias", "control", control, "serve");
  await waitFor(() => headscale("users", "list"));
  const personal = headscale("users", "create", "personal").id;
  const other = headscale("users", "create", "other").id;
  for (const host of machines) {
    const name = id + "-" + host;
    docker("run", "-d", "--rm", "--network", id, "--name", name, "--hostname", host,
      "--device=/dev/net/tun", "--cap-add=NET_ADMIN", id);
    const { key } = headscale("preauthkeys", "create", "--user", String(host === "other" ? other : personal));
    execFileSync("docker", ["exec", "-i", name, "tailscale", "up", "--login-server=http://control:8080",
      "--auth-key=file:/dev/stdin", "--accept-dns=false", "--timeout=20s"], { input: key, timeout: 30_000 });
    await start(host);
    assert.match(hostCommand(host, "status"), /Tailscale off/);
    assert.match(hostCommand(host, "on"), /sharing/);
  }
  const addresses = ["-4", "-6"].map(family => run("server", "tailscale", "ip", family));
  for (const client of ["laptop", "other"]) {
    await waitFor(() => run(client, "tailscale", "ping", "--until-direct", "--timeout=3s", "--c=3", addresses[0]));
  }
  run("server", "sh", "-c", "echo 'bytes from the server' >/home/node/example.txt");
  await waitFor(() => assert.match(hostCommand("laptop", "status"), /server — online/));
  run("other", "node", "check.mjs", "other", ...addresses);
  console.log("Verified that another Tailscale user cannot discover or access this host.");
  const session = run("laptop", "node", "check.mjs", "laptop", ...addresses);
  console.log("Verified discovery, streaming, retry, file ranges and local-only controls over IPv4 and IPv6.");
  assert.match(hostCommand("server", "off"), /Tailscale off/);
  assert.match(hostCommand("laptop", "status"), /server — offline/);
  run("server", "node", "-e", 'process.kill(require("/home/node/.local/state/app.unimux.host/discovery.json").pid, "SIGTERM")');
  await waitFor(() => run("server", "test", "!", "-f", "/home/node/.local/state/app.unimux.host/discovery.json"));
  await start("server");
  assert.match(hostCommand("server", "status"), /Tailscale off/);
  assert.match(hostCommand("server", "on"), /sharing/);
  assert.equal(run("laptop", "node", "check.mjs", "laptop", ...addresses, session), session);
  console.log("Verified sharing and session recovery across a daemon restart.");
}

process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
process.once("exit", () => {
  remove("rm", "-f", ...machines.map(host => id + "-" + host), control);
  remove("network", "rm", id);
  remove("image", "rm", id, control);
  rmSync(dir, { recursive: true, force: true });
});

await test();
