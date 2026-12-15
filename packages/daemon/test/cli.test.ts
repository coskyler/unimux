import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDaemon } from "../src/daemon.js";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { codexProvider } from "../src/services/agent/providers/codex/adapter.js";
import { connect } from "./client.js";

test("CLI help and dispatch use the calling session's command overrides", async () => {
  await using cleanup = new AsyncDisposableStack();
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-cli-"));
  cleanup.defer(() => rm(dataDir, { recursive: true, force: true }));
  const claude = claudeProvider();
  const daemon = await startDaemon({ dataDir, port: 0 }, [claude, codexProvider(), {
    ...claude, id: "limited", cliOverrides: { identify: false, tree: false, "open source": false, tasks: false },
  }]);
  cleanup.defer(() => daemon.close());
  const client = await connect(daemon.discovery);
  cleanup.defer(() => client.close());
  async function session(provider: string) {
    const created = await client.rpc<{ id: string }>("session.create", { loginId: provider, cwd: dataDir });
    return created.id;
  }
  const entry = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
  async function run(sessionId: string | undefined, ...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], {
      env: { ...process.env, UNIMUX_SESSION_ID: sessionId ?? "", UNIMUX_DATA_DIR: dataDir },
    });
    return stdout.trim();
  }

  const outside = await run(undefined, "--help");
  assert.match(outside, /unimux tree/);
  assert.match(outside, /unimux open source/);
  assert.doesNotMatch(outside, /unimux (identify|tasks)/);
  const claudeId = await session("claude");
  const claudeTasks = await run(claudeId, "tasks", "--help");
  assert.match(claudeTasks, /tasks wait TASK_ID/);
  assert.match(claudeTasks, /tasks unwait TASK_ID/);
  assert.doesNotMatch(claudeTasks, /unimux tree/);
  const codexId = await session("codex");
  assert.match(await run(codexId, "--help"), /unimux identify/);
  assert.doesNotMatch(await run(codexId, "tasks", "--help"), /tasks (un)?wait/);
  assert.deepEqual(JSON.parse(await run(codexId, "tasks", "--json")), []);
  for (const action of ["wait", "unwait"]) {
    await assert.rejects(run(codexId, "tasks", action, "test"), /unavailable for this session/);
    await assert.rejects(run(claudeId, "tasks", action, "test"), /Task is no longer pending/);
  }
  const limited = await session("limited");
  assert.equal(await run(limited, "--help"), "No Unimux commands are available in this session.");
  for (const args of [["identify"], ["tree", "--all"], ["open", "source"], ["tasks"]]) {
    await assert.rejects(run(limited, ...args), /unavailable for this session/);
  }
  await assert.rejects(run("unknown-session", "--help"), /Session does not exist/);
});
