import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connect } from "../packages/daemon/dist/test/client.js";
import { claudeApiFixture } from "../packages/daemon/dist/test/fixtures/claude-api.js";

const [application, runtime] = await Promise.all(process.argv.slice(2).map(arg => realpath(arg)));
const scratch = await mkdtemp(join(tmpdir(), "unimux-install-"));
const windows = process.platform === "win32";
const helper = join(runtime, "dist", "bin", windows ? "unimux-tailnet.exe" : "unimux-tailnet");
const help = await promisify(execFile)(helper, ["--help"], { windowsHide: true });
assert.match(help.stderr, /Tailnet service port/);
await access(join(runtime, "dist", "bin", "TAILNET-LICENSES.txt"));
const profile = JSON.parse(await readFile(new URL("../packages/ui/src-tauri/tauri.official.conf.json", import.meta.url))).identifier;
const anthropic = await readdir(join(runtime, "node_modules", "@anthropic-ai"));
assert.ok(!anthropic.some(name => name.startsWith("claude-agent-sdk-")), "Installer must not bundle Claude Code");
const api = await claudeApiFixture();
const devDir = join(scratch, "dev");
const env = { ...process.env, [windows ? "LOCALAPPDATA" : "XDG_STATE_HOME"]: scratch,
  UNIMUX_CLAUDE_PATH: api.executable,
  UNIMUX_DATA_DIR: devDir, UNIMUX_DISABLE_TAILSCALE: "1", CLAUDE_CONFIG_DIR: join(scratch, "claude"), CODEX_HOME: join(scratch, "codex"),
  ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "unimux-local-fixture",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", NO_PROXY: "127.0.0.1,localhost" };
for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "UNIMUX_CODEX_PATH", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete env[key];
await mkdir(env.CLAUDE_CONFIG_DIR);
const options = { cwd: scratch, env };
const exec = promisify(execFile);
const start = (file, args = []) => spawn(file, args, { ...options, stdio: ["ignore", "inherit", "inherit"] });
const readDiscovery = async dir => JSON.parse(await readFile(join(dir, "discovery.json"), "utf8"));
async function waitFor(fn) {
  const deadline = Date.now() + 45_000;
  for (;;) {
    try { return await fn(); } catch (error) { if (Date.now() >= deadline) throw error; }
    await delay(250);
  }
}
async function tree() {
  const cli = join(runtime, "bin", windows ? "unimux.cmd" : "unimux");
  const { stdout } = windows
    ? await exec("cmd.exe", ["/d", "/s", "/c", `""${cli}" tree --all --json"`], { ...options, windowsVerbatimArguments: true, timeout: 8000 })
    : await exec(cli, ["tree", "--all", "--json"], { ...options, timeout: 8000 });
  assert.deepEqual(JSON.parse(stdout), []);
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

let ui, dev, client, discovery;
try {
  dev = start(process.execPath, [fileURLToPath(new URL("../packages/daemon/dist/src/main.js", import.meta.url))]);
  const devDiscovery = await waitFor(() => readDiscovery(devDir));
  ui = start(application);
  const officialDir = join(scratch, profile);
  discovery = await waitFor(() => readDiscovery(officialDir));
  assert.notEqual(discovery.instanceId, devDiscovery.instanceId);
  assert.notEqual(discovery.url, devDiscovery.url);
  await Promise.all([devDir, officialDir].map(dir => access(join(dir, "sessions.sqlite"))));
  await waitFor(tree);
  client = await connect(discovery);
  const providers = await client.rpc("providers.list");
  assert.equal(providers.find(provider => provider.id === "codex")?.available, true, "Installed Codex CLI must be available");
  const { id: sessionId } = await client.rpc("session.create", { loginId: "claude", cwd: scratch });
  await client.rpc("session.subscribe", { sessionId });
  const { turnId } = await client.rpc("session.send", { sessionId, clientMessageId: crypto.randomUUID(), text: "Check the installed build." });
  const settled = await client.event(e => e.type === "session.status" && e.turnId === turnId && e.outcome, 45_000);
  assert.equal(settled.outcome, "completed", settled.error);
  assert.ok(api.streamedPrompts.some(body => body.includes("Check the installed build.")));
  client.close();
  await stop(ui);
  ui = start(application);
  await waitFor(tree);
  assert.equal((await readDiscovery(officialDir)).instanceId, discovery.instanceId);
  client = await connect(discovery);
  const state = await client.rpc("session.subscribe", { sessionId });
  assert.equal(state.session.id, sessionId);
  assert.ok(JSON.stringify(state).includes(api.responseText));
  console.log("Installed UI connected, packaged CLI read workspace layout, Claude completed a fixture turn, and the session survived reopening alongside a separate dev daemon.");
} finally {
  client?.close();
  await stop(ui);
  if (discovery) process.kill(discovery.pid);
  await stop(dev);
  api.api.closeAllConnections();
  api.api.close();
}
