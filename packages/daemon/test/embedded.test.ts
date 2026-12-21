import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { claim, embedded } from "../src/hosts/embedded.js";

test("local tickets require both proofs and preserve data next to the handshake", async t => {
  for (const valid of [false, true]) {
    const key = randomBytes(64);
    const server = createServer(socket => {
      socket.on("error", () => socket.destroy());
      socket.once("data", auth => {
        assert.deepEqual(auth, key.subarray(0, 32));
        socket.write(key.subarray(32, 38));
        setImmediate(() => socket.write(Buffer.concat([valid ? key.subarray(38) : Buffer.alloc(26), Buffer.from("GET /host".repeat(32))])));
      });
    }).listen(0, "127.0.0.1");
    t.after(() => { server.close(); });
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const attempt = claim({ port: addr.port, secret: key.toString("hex") }, t.signal);
    if (!valid) await assert.rejects(attempt, /proof/);
    else {
      const socket = await attempt;
      const first = once(socket, "data");
      socket.resume();
      assert.equal((await first)[0].toString(), "GET /host".repeat(32));
      socket.destroy();
    }
  }
});

test("helper runs only on open, receives no auth environment and closes with its owner", async t => {
  process.env.TS_EMBEDDED_TEST = "private";
  process.env.UNIMUX_EMBEDDED_TEST = "private";
  t.after(() => { delete process.env.TS_EMBEDDED_TEST; delete process.env.UNIMUX_EMBEDDED_TEST; });
  const command = `
    const lines = require("readline").createInterface({input:process.stdin});
    lines.on("line", line => {
      const {id, op} = JSON.parse(line);
      if (op === "login") return process.exit(1);
      if (op !== "status") return;
      const result = { state:"signIn", peers:[], account: Object.keys(process.env).filter(k=>k.startsWith("TS_")||k.startsWith("UNIMUX_")).join() };
      console.log(JSON.stringify({id,result}));
    });
  `;
  const tailnet = embedded("unused", 46898, [process.execPath, "-e", command, "--"]);
  const changed = Promise.withResolvers<void>();
  const node = tailnet.open(changed.resolve);
  t.after(() => node.close());
  const status = await node.status(t.signal);
  assert.equal(status.state, "signIn");
  assert.equal(status.account, "");
  await assert.rejects(node.login(), /Tailscale/);
  await changed.promise;
  assert.equal(node.closed, true);
  await assert.rejects(node.status(t.signal));
  const next = tailnet.open(() => {});
  assert.equal((await next.status(t.signal)).state, "signIn");
  await next.close();
  assert.equal(next.closed, true);
});

test("a missing helper fails closed", async t => {
  const node = embedded("unused", 46898, ["missing-unimux-test-helper"]).open(() => {});
  await assert.rejects(node.status(t.signal), /Tailscale/);
  await node.close();
});
