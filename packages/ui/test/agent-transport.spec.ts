import { expect, test } from "@playwright/test";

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
