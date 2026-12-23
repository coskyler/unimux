import { execFile } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { test } from "./hosts";

const run = promisify(execFile);
async function sim(...args: string[]) {
  return (await run("xcrun", ["simctl", ...args])).stdout.trim();
}

// An isolated simulator keeps the test identity out of the developer's
// normal simulator and needs neither an Apple account nor a live tailnet.
test("dev and official iPhone apps keep separate hosts, credentials and chats after relaunch", async ({ hosts }) => {
  const { devices } = JSON.parse(await sim("list", "-j", "devices", "available"));
  const types = Object.entries(devices).filter(([runtime]) => runtime.includes("iOS-"))
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }));
  const [runtime, phones] = types[0]!;
  const phone = (phones as { deviceTypeIdentifier: string }[]).find(d => d.deviceTypeIdentifier.includes(".iPhone-"));
  if (!phone) throw new Error("Install an iPhone simulator in Xcode first.");

  await using resources = new AsyncDisposableStack();
  const dir = await mkdtemp(join(tmpdir(), "unimux-iphone-"));
  resources.defer(() => rm(dir, { recursive: true, force: true }));
  await cp("test/ios", dir, { recursive: true });
  // XCTest controls only the remote side. The app must detect the lost stream itself.
  await using seed = createServer(async (request, response) => {
    try {
      if (request.url === "/handoff") {
        const [chat] = await hosts.laptop.rpc<{ id: string }[]>("sessions.list");
        await hosts.stall();
        await hosts.laptop.rpc("session.send", {
          sessionId: chat!.id, clientMessageId: "handoff", text: "after handoff",
        });
      } else {
        await hosts.laptop.rpc("session.create", { sessionId: "incoming", loginId: "codex", cwd: join(hosts.laptop.home, "checkout") });
        await hosts.laptop.rpc("session.send", {
          sessionId: "incoming", clientMessageId: "history", text: "A long transcript.\n\n".repeat(60) + "End of history",
        });
      }
      response.end("ready");
    } catch (error) {
      console.error(error);
      response.writeHead(500).end();
    }
  });
  seed.listen(0, "127.0.0.1");
  await once(seed, "listening");
  const address = seed.address();
  if (!address || typeof address === "string") throw new Error("Missing simulator fixture address");
  await run("xcodegen", ["generate"], { cwd: dir, env: {
    ...process.env, CONTROL_URL: hosts.control, CREATE_CHAT_URL: "http://127.0.0.1:" + address.port,
  } });
  const id = await sim("create", "Unimux Test", phone.deviceTypeIdentifier, runtime);
  resources.defer(async () => { await sim("delete", id); });
  await sim("boot", id);
  await sim("bootstatus", id);
  await sim("install", id, process.env.UNIMUX_SIMULATOR_APP!);
  await sim("install", id, process.env.UNIMUX_SIMULATOR_OFFICIAL_APP!);
  try {
    await run("xcodebuild", ["test", "-scheme", "Mobile", "-destination", "platform=iOS Simulator,id=" + id,
      "-derivedDataPath", "./Derived", "-parallel-testing-enabled", "NO", "-jobs", "2"],
      { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 185_000 });
  } catch (e) {
    const { stdout } = e as { stdout?: string };
    console.error(stdout?.slice(-9000));
    throw e;
  }
  const chats = await Promise.all([hosts.laptop, hosts.studio].map(host => host.rpc<unknown[]>("sessions.list")));
  expect(chats.map(list => list.length)).toEqual([2, 1]);
});
