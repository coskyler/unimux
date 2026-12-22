import { expect, test } from "@playwright/test";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol";

test("mismatched hello never gets a prompt or login request", async ({ page }) => {
  const received: string[] = [];
  const peer = { id: "00000000-0000-4000-8000-000000000001", version: PROTOCOL_VERSION, homeDirectory: "/home/me", name: "laptop", online: true };
  await page.routeWebSocket("ws://127.0.0.1:41512/**", socket => {
    socket.onMessage(data => {
      const message = JSON.parse(String(data));
      received.push(message.method);
      socket.send(JSON.stringify({
        jsonrpc: "2.0", id: message.id, result: { hostId: "wrong", version: PROTOCOL_VERSION, instanceId: "old" },
      }));
    });
  });
  await page.addInitScript(peer => {
    Object.assign(window, { __TAURI__: { core: { invoke: async () => ({
      state: "connected", owner: "test:phone", peers: [peer], token: "test", port: 41512,
    }) } } });
    localStorage.setItem("unimux.mobile.tailscale", "on");
  }, peer);
  await page.goto("/");
  await expect(page.getByText(/identity changed/i)).toBeVisible();
  expect(received).toContain("hello");
  expect(received.every(method => method === "hello")).toBeTruthy();
  await expect(page.getByRole("button", { name: /^Host:/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New chat" })).toBeDisabled();
});
