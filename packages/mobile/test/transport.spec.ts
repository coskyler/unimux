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

test("a missing host never redirects an open draft and an account change hides it", async ({ page }) => {
  const laptop = { id: "00000000-0000-4000-8000-000000000001", version: PROTOCOL_VERSION, homeDirectory: "/home/me", name: "laptop", online: true };
  const studio = { ...laptop, name: "studio", id: "00000000-0000-4000-8000-000000000002" };
  let peers = [laptop, studio];
  let owner = "user:phone";
  await page.routeWebSocket("ws://127.0.0.1:41512/**", socket => socket.onMessage(data => {
    const { method, id, params } = JSON.parse(String(data));
    const result = method === "hello" ? { hostId: params.hostId, version: PROTOCOL_VERSION, instanceId: "a" } : [];
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }));
  await page.exposeFunction("native", () => ({ state: "connected", peers, owner, token: "test", port: 41512 }));
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, "native") } } });
    localStorage.setItem("unimux.mobile.tailscale", "on");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "New chat" }).tap();
  const field = page.getByRole("textbox", { name: "Message" });
  await field.fill("still on laptop");
  peers = [studio];
  await page.reload();
  await expect(field).toHaveValue("still on laptop");
  await expect(page.getByRole("button", { name: "Host: laptop" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  owner = "other:phone";
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(field).toHaveCount(0);
  await expect(page.getByText("still on laptop")).toHaveCount(0);
  await expect(page.getByText("No chats yet")).toBeVisible();
});
