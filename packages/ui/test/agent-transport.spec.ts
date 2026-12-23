import { expect, test } from "@playwright/test";
import { messageFrames } from "@unimux/daemon-protocol";

test("partial replies extend the response deadline while a silent request still times out", async ({ page }) => {
  await page.route("**/transport-fixture.html", route => route.fulfill({ contentType: "text/html", body: "<title>Transport</title>" }));
  await page.clock.install({ time: new Date("2026-06-01T10:00:00Z") });
  await page.goto("/transport-fixture.html");
  await page.clock.pauseAt(new Date("2026-06-01T10:01:00Z"));
  const fixture = await page.evaluateHandle(async () => {
    const path = "/src/agentClient/client.ts";
    const { AgentClient } = await import(path);
    let receive!: (frame: string) => void;
    const ids: number[] = [];
    const client = new AgentClient({ async connect(handler: typeof receive) {
      receive = handler;
      return { close() {}, async send(frame: string) { ids.push(JSON.parse(frame).id); } };
    } });
    const release = client.retain();
    await Promise.resolve();
    const read = () => client.request("logins.list", {}).then((rows: unknown[]) => rows.length, (e: Error) => e.message);
    return { receive, release, ids, read, first: read(), second: read() };
  });
  const id = await fixture.evaluate(f => f.ids[0]);
  const frames = [...messageFrames(JSON.stringify({ jsonrpc: "2.0", id, result: [{ name: "x".repeat(260_000) }] }))];
  for (const frame of frames) {
    await page.clock.runFor(6000);
    await fixture.evaluate((f, frame) => f.receive(frame), frame);
  }
  expect(await fixture.evaluate(f => f.first)).toBe(1);
  await page.clock.runFor(7000);
  const other = await fixture.evaluate(f => {
    void f.read();
    return f.ids.at(-1);
  });
  for (const frame of messageFrames(JSON.stringify({ jsonrpc: "2.0", id: other, result: ["x".repeat(80_000)] }))) {
    await fixture.evaluate((f, frame) => f.receive(frame), frame);
  }
  // A quick fragmented reply to another request cannot reset the silent one's budget.
  await page.clock.runFor(3000);
  expect(await fixture.evaluate(f => Promise.race([f.second, "still waiting"]))).toBe("The daemon did not reply.");
  const stalled = await fixture.evaluateHandle(f => ({ result: f.read() }));
  await fixture.evaluate((f, frame) => f.receive(frame), frames[0]!);
  await page.clock.runFor(16_000);
  expect(await stalled.evaluate(f => f.result)).toBe("The daemon did not reply.");
  await fixture.evaluate(f => f.release());
});

test("a failed fragment retires the stream before the next queued request", async ({ page }) => {
  await page.route("**/transport-fixture.html", route => route.fulfill({ contentType: "text/html", body: "<title>Transport fixture</title>" }));
  await page.goto("/transport-fixture.html");
  const result = await page.evaluate(async () => {
    const modulePath = "/src/agentClient/transport.ts";
    const { getAgentTransport } = await import(modulePath);
    let frames = 0, disconnects = 0;
    Object.assign(window, { __TAURI__: { core: {
      Channel: class {},
      async invoke(command: string) {
        if (command === "agent_connect") return {connectionId: "fixture"};
        if (command === "agent_send" && ++frames === 2) throw new Error("connection lost");
      },
    } } });
    const connection = await getAgentTransport().connect(() => {}, () => { disconnects++; });
    const sent = await Promise.allSettled([connection.send("x".repeat(150_000)), connection.send("next")]);
    return { frames, disconnects, results: sent.map(p => p.status) };
  });
  expect(result).toEqual({ frames: 2, disconnects: 1, results: ["rejected", "rejected"] });
});

test("a remote channel sends only its host ID to the bridge and attaches file contents", async ({ page }) => {
  await page.route("**/transport-fixture.html", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><meta name=viewport content=width=device-width><button>Attach</button>" }));
  await page.goto("/transport-fixture.html");
  const peer = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const opened = await page.evaluate(async id => {
    const modulePath = "/src/agentClient/transport.ts";
    const { getAgentTransport } = await import(modulePath);
    let opened: string | undefined;
    Object.assign(window, { __TAURI__: { core: {
      Channel: class {},
      async invoke(command: string, args: {hostId?: string}) {
        if (command !== "agent_connect") throw new Error("Unexpected native command");
        opened = args.hostId;
        return {connectionId: "peer"};
      },
    } } });
    const transport = getAgentTransport();
    await transport.connect(() => {}, () => {}, id);
    document.querySelector("button")!.onclick = async () => {
      const files = await transport.chooseAttachments(id);
      document.body.textContent = await files[0].text();
    };
    return opened;
  }, peer);
  expect(opened).toBe(peer);
  const pick = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach" }).press("Enter");
  await (await pick).setFiles({name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("uploaded bytes")});
  await expect(page.locator("body")).toHaveText("uploaded bytes");
});
