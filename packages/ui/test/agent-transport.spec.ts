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
