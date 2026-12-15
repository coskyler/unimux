import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ProviderAuthAction, ProviderAuthState } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";
import { claudeAuth } from "../src/services/agent/providers/claude/auth.js";
import { connect } from "./client.js";

const exec = promisify(execFile);
const fakeCli = `
  import { existsSync, writeFileSync } from "node:fs";
  import { createInterface } from "node:readline";
  const [path, namespace, action] = process.argv.slice(1);
  if (namespace !== "auth") process.exit(2);
  if (action === "status") {
    const loggedIn = existsSync(path);
    console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none" }));
    process.exitCode = loggedIn ? 0 : 1;
  } else {
    console.log("https://claude.com.invalid/cai/oauth/authorize?state=ignored");
    process.stdout.write("https://claude.com/cai/oauth/");
    setTimeout(() => console.log("authorize?state=fixture\\nPaste code here if prompted >"), 25);
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (code) => {
      if (code !== "fixture-code") return;
      writeFileSync(path, "");
      rl.close();
      process.stdin.unref();
    });
  }
`;

test("native Claude sign-in is shared, cancellable and can receive a verification code", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "unimux-claude-auth-"));
  let starts = 0;
  const auth = claudeAuth(() => process.execPath, (file, args, options) => {
    if (args[1] === "login") starts++;
    return exec(file, ["--input-type=module", "--eval", fakeCli, "--", join(dataDir, "signed-in"), ...args], options);
  });
  const daemon = await startDaemon({ dataDir, port: 0 }, [{ ...claudeProvider(), ...auth }]);
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const client = await connect(daemon.discovery);
  const action = (input: ProviderAuthAction) => client.rpc<ProviderAuthState>("login.auth", { loginId: "claude", ...input });
  async function waitFor(predicate: (state: ProviderAuthState) => boolean) {
    const deadline = performance.now() + 3000;
    do {
      const current = await action({ action: "status" });
      if (predicate(current)) return current;
      await delay(20);
    } while (performance.now() < deadline);
    assert.fail("Expected an authentication state");
  }

  assert.deepEqual(await action({ action: "status" }), { status: "signed_out" });
  const first = await action({ action: "start" });
  assert.equal(first.status, "signing_in");
  assert.equal((await action({ action: "start" })).status, "signing_in");
  assert.equal(starts, 1);
  assert.deepEqual(await action({ action: "cancel" }), { status: "signed_out" });
  await assert.rejects(action({ action: "code", code: "fixture-code" }), /not accepting/);

  await action({ action: "start" });
  const prompt = await waitFor((state) => state.status === "signing_in" && !!state.acceptsCode);
  assert.deepEqual(prompt, {
    status: "signing_in", browserUrl: "https://claude.com/cai/oauth/authorize?state=fixture", acceptsCode: true,
  });
  await action({ action: "code", code: "fixture-code" });
  await waitFor((state) => state.status === "signed_in");
  assert.deepEqual(await client.rpc("sessions.list"), []);
});

test("Claude launches SDK discovery and authentication with each login's own configuration", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-profiles-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await Promise.all(["work","home"].map(async loginId => {
    const directory = join(root,loginId);
    const context = {loginId, directory, verify(account?: string, org?: string) {
      assert.equal(account,loginId+"@example.test");
      assert.equal(org,"org");
    }};
    const env = { ...process.env, CLAUDE_CONFIG_DIR:directory };
    const native = claudeAuth(() => process.execPath, (file, args, options) => exec(file, ["--eval",
      'console.log(JSON.stringify({loggedIn:true,email:require("node:path").basename(process.env.CLAUDE_CONFIG_DIR)+"@example.test",orgId:"org"}))',
      "--", ...args], options), env, context);
    assert.equal((await native.auth({action:"status"})).status,"signed_in");
    const adapter = claudeProvider({context, executable:process.execPath, loadQuery: async () => ({options}) => {
      assert.equal(options.env?.CLAUDE_CONFIG_DIR, directory);
      return {async *[Symbol.asyncIterator]() {}, close(){}, async interrupt(){}, async supportedModels(){return [];}};
    }});
    await adapter.details!(root);
  }));
});
