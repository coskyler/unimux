import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { test } from "./fixtures/hosts";

test("embedded sign-in opens only on request and grants no incoming access", async ({ page, hosts }) => {
  await hosts.laptop.rpc("test.connection", "signIn");
  await page.setViewportSize({ width: 680, height: 480 });
  await page.goto("/settings.html#hosts");
  const enabled = page.getByRole("checkbox", { name: /Use Tailscale/ });
  const share = page.getByRole("checkbox", { name: /Allow remote access/ });
  const login = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(login).toHaveCount(0);
  await enabled.click();
  await expect(login).toBeEnabled();
  await expect(share).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Other hosts" })).toHaveCount(0);
  const opened = () => page.evaluate(() => sessionStorage.getItem("openedLink"));
  expect(await opened()).toBeNull();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-login.png" });
  await login.click();
  await expect.poll(opened).toBe("https://login.tailscale.com/a/test");
  await expect(page.getByText(/Finish signing in/)).toBeVisible();
  await hosts.laptop.rpc("test.connection", "approval");
  await expect(page.getByText(/approve this device/)).toBeVisible();
  await expect(share).toHaveCount(0);
  await hosts.laptop.rpc("test.connection", "connected");
  await expect(page.getByText("personal@example.org")).toBeVisible();
  await expect(share).not.toBeChecked();
  await share.click();
  await expect(share).toBeChecked();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(enabled).not.toBeChecked();
  await expect(share).toHaveCount(0);
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ enabled: false, sharing: false, listening: false });
  await enabled.click();
  await expect(login).toBeEnabled();
  await hosts.laptop.rpc("test.connection", "restricted");
  await expect(page.getByText(/untagged/)).toBeVisible();
  await expect(share).toHaveCount(0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(enabled).not.toBeChecked();
});

test("Settings headings use primary text and Refresh sits beside Other hosts outside the list", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 680, height: 480 });
  await page.goto("/settings.html#hosts");
  const enable = page.getByRole("checkbox", { name: /Use Tailscale/ });
  await enable.click();
  const peers = page.getByRole("region", { name: "Other hosts" });
  await expect(peers).toContainText("No other hosts");
  const refresh = peers.getByRole("button", { name: "Refresh" });
  const heading = peers.getByRole("heading");
  const primary = await page.getByRole("heading", { level: 1 }).evaluate(el => getComputedStyle(el).color);
  await expect(heading).toHaveCSS("color", primary);
  const device = page.getByRole("region", { name: "This device" });
  await expect(device.locator("header")).toContainText("Laptop");
  await expect(device.locator(".settings-row")).toHaveCount(3);
  const edge = (await device.getByRole("heading").boundingBox())!.x;
  const header = (await device.locator("header").boundingBox())!;
  for (const key of await device.locator(".settings-key").all()) {
    expect((await key.boundingBox())!.x).toBe(edge);
  }
  for (const checkbox of await device.getByRole("checkbox").all()) {
    const box = (await checkbox.boundingBox())!;
    expect(box.x + box.width).toBeCloseTo(header.x + header.width, 0);
  }
  await expect(refresh.locator("svg")).toBeVisible();
  await expect(refresh).toHaveCSS("box-shadow", "none");
  await expect(refresh).toHaveCSS("padding", "0px");
  expect((await refresh.boundingBox())!.height).toBeLessThanOrEqual((await heading.boundingBox())!.height);
  await expect(peers.locator(".settings-row")).toHaveCount(0);
  const center = (box: { y: number; height: number } | null) => box!.y + box!.height / 2;
  expect(Math.abs(center(await refresh.boundingBox()) - center(await heading.boundingBox()))).toBeLessThan(2);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-empty.png" });
  await hosts.join();
  await expect(peers).toContainText("Server");
  await expect(peers.locator(".settings-row")).toHaveCount(1);
  await page.setViewportSize({ width: 420, height: 320 });
  await device.getByText("Laptop").evaluate(el => { el.textContent = "workstation-" + "long-hostname-".repeat(3) + "01"; });
  expect((await device.getByRole("heading").boundingBox())!.height).toBe((await heading.boundingBox())!.height);
  expect(await device.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.getByRole("button", { name: "Appearance" }).click();
  await expect(page.getByRole("heading", { name: "Themes" })).toHaveCSS("color", primary);
});

test("a listener failure stays under remote access and Refresh restores the active description", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 680, height: 480 });
  await page.goto("/settings.html#hosts");
  await page.getByRole("checkbox", { name: /Use Tailscale/ }).click();
  const row = page.locator("label").filter({ hasText: "Allow remote access" });
  const blocker = createServer();
  blocker.listen(hosts.laptop.device.port, "127.0.0.1");
  await once(blocker, "listening");
  try {
    await row.getByRole("checkbox").click();
    await expect(row.getByRole("status")).toContainText("Could not share this host");
    await expect(row.getByRole("checkbox")).toBeChecked();
    await expect(row).not.toContainText("Your other devices can run agents");
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-error.png" });
  } finally {
    await new Promise<void>(resolve => blocker.close(() => resolve()));
  }
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(row).toContainText("Your other devices can run agents");
  await expect(row.getByRole("status")).toHaveCount(0);
});

test("a failed save alerts only the affected setting and never grants access", async ({ page, hosts }) => {
  await page.goto("/settings.html#hosts");
  const file = join(hosts.laptop.home, ".unimux-test", "hosts.json");
  const discovery = page.locator("label").filter({ hasText: "Use Tailscale" });
  const access = page.locator("label").filter({ hasText: "Allow remote access" });
  for (const row of [discovery, access]) {
    await rm(file);
    await mkdir(file);
    await row.getByRole("checkbox").click();
    await expect(row.getByRole("alert")).toContainText("Could not save hosts.json");
    await expect(row.getByRole("checkbox")).not.toBeChecked();
    await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ sharing: false, listening: false });
    await rm(file, { recursive: true });
    await row.getByRole("checkbox").click();
    await expect(row.getByRole("checkbox")).toBeChecked();
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});

test("Hosts follows devices joining and leaving, and sharing only changes inbound access", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 680, height: 480 });
  await page.goto("/settings.html");
  await page.getByRole("button", { name: "Hosts" }).click();
  const enabled = page.getByRole("checkbox", { name: /Use Tailscale/ });
  const sharing = page.getByRole("checkbox", { name: /Allow remote access/ });
  const peers = page.getByRole("region", { name: "Other hosts" });
  await expect(page.getByRole("checkbox").first()).toHaveAccessibleName(/Use Tailscale/);
  await expect(enabled).not.toBeChecked();
  const device = page.getByRole("region", { name: "This device" });
  await expect(sharing).toHaveCount(0);
  await expect(peers).toHaveCount(0);
  await expect(device.locator(".settings-row")).toHaveCount(1);
  await expect(device.locator("header")).toHaveText("This device");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-off.png" });
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ enabled: false, sharing: false, listening: false });
  await enabled.click();
  await expect(enabled).toBeChecked();
  await expect(sharing).toBeVisible();
  await expect(sharing).not.toBeChecked();
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ enabled: true, sharing: false, listening: false });
  await sharing.click();
  await expect(sharing).toBeChecked();
  await expect(device.locator("header")).toContainText("Laptop");
  await expect(device).toContainText("Your other devices can run agents");
  await expect(device.locator(".settings-row")).toHaveCount(3);
  await expect(device.getByText("Sharing", { exact: true })).toHaveCount(0);
  await expect(peers).toContainText("No other hosts");
  await hosts.join();
  await expect(peers).toContainText("Server");
  await expect(peers).toContainText("Online");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-settings.png" });
  await sharing.click();
  await expect(sharing).not.toBeChecked();
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ sharing: false, listening: false });
  await page.reload();
  await expect(sharing).not.toBeChecked();
  await expect(peers).toContainText("Online");
  await hosts.server.rpc("hosts.update", { sharing: false });
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(peers).toContainText("Offline");
  await sharing.click();
  await expect(sharing).toBeChecked();
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ sharing: true, listening: true });
  await hosts.server.rpc("hosts.update", { sharing: true });
  await hosts.refresh();
  await expect(peers).toContainText("Online");
  await enabled.click();
  await expect(enabled).not.toBeChecked();
  await expect(peers).toHaveCount(0);
  await expect.poll(() => hosts.laptop.rpc("hosts.list")).toMatchObject({ enabled: false, listening: false, peers: [] });
  await page.reload();
  await expect(enabled).toBeEnabled();
  await expect(enabled).not.toBeChecked();
  await expect(sharing).toHaveCount(0);
  await expect(device.locator("header")).toHaveText("This device");
  await enabled.click();
  await expect(enabled).toBeChecked();
  await expect(sharing).toBeChecked();
  await expect(device).toContainText("Your other devices can run agents");
  await expect(peers).toContainText("Online");
});

test("the composer hides a solitary host, switches only before sending and keeps choices on their own host", async ({ page, hosts }) => {
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message" });
  const host = page.getByRole("button", { name: /^Host:/ });
  await expect(page.getByRole("button", { name: "Model: Laptop One" })).toBeVisible();
  await expect(host).toHaveCount(0);
  const catalog = await hosts.join();
  await expect(host).toHaveAccessibleName("Host: Laptop");
  expect(await host.evaluate(button => button.nextElementSibling?.getAttribute("aria-label"))).toBe("Folder: ~");
  await message.fill("my draft");
  await host.click();
  const menu = page.getByRole("menu", { name: "Host" });
  await expect(menu.getByRole("menuitemradio", { name: /Laptop/ })).toBeChecked();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/host-picker.png" });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(host).toBeFocused();
  await host.click();
  await page.keyboard.type("serv");
  await page.keyboard.press("Enter");
  await expect(host).toHaveAccessibleName("Host: Server");
  await expect(message).toHaveValue("my draft");
  await expect(message).toBeFocused();
  await page.getByRole("button", { name: "Model: Server One" }).click();
  await page.getByRole("menuitemradio", { name: "Server Two" }).click();
  await page.getByRole("button", { name: "Folder: ~" }).click();
  const dialog = page.getByRole("dialog", { name: "Choose folder" });
  await expect(dialog).toHaveClass(/choice-picker/);
  await expect(dialog).toContainText(hosts.server.home);
  await expect(dialog.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  const location = dialog.getByRole("button", { name: "Home" }).locator(".popup-row-label");
  await expect(location).toHaveCSS("direction", "rtl");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await dialog.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/remote-folder.png" });
  await dialog.getByRole("menuitem", { name: "checkout" }).click();
  await expect(location).toHaveText(join(hosts.server.home, "checkout"));
  await dialog.getByRole("button", { name: "Home" }).hover();
  await expect(page.getByRole("tooltip")).toContainText(join(hosts.server.home, "checkout"));
  await dialog.getByRole("menuitem", { name: "Select folder" }).click();
  await expect(page.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await page.reload();
  await expect(message).toHaveValue("my draft");
  await expect(host).toHaveAccessibleName("Host: Server");
  await expect(page.getByRole("button", { name: "Model: Server Two" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Laptop login usage" })).toContainText("12%");
  await expect(page.getByRole("button", { name: "Server login usage" })).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("article", { name: "Assistant" }).getByText("Server received my draft")).toBeVisible();
  await expect(host).toBeDisabled();
  expect(await hosts.server.rpc("sessions.list")).toMatchObject([{ cwd: expect.stringContaining("checkout"), model: "Two" }]);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("unimux.workspaces.v3"))).toContain(catalog.peers[0]!.id);

  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(host).toBeEnabled();
  await expect(host).toHaveAccessibleName("Host: Server");
  await expect(message).toHaveValue("");
  await expect(page.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Model: Server Two" })).toBeVisible();
  await host.click();
  await page.getByRole("menuitemradio", { name: /Laptop/ }).click();
  await expect(page.getByRole("button", { name: "Folder: ~" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Model: Laptop One" })).toBeVisible();
  await message.fill("/resume");
  await message.press("Enter");
  const recent = page.getByRole("dialog", { name: "Recent sessions" });
  await expect(recent).toContainText("No saved sessions.");
  await page.keyboard.press("Escape");
  await host.click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await expect(page.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await message.fill("/resume");
  await message.press("Enter");
  await recent.getByRole("menuitem", { name: /Server login/ }).click();
  await expect(page.getByRole("article", { name: "Assistant" }).getByText("Server received my draft")).toBeVisible();
  await expect(host).toBeDisabled();
  await message.fill("/clear");
  await page.getByRole("button", { name: "Run command" }).click();
  await expect(host).toBeEnabled();
  await expect(host).toHaveAccessibleName("Host: Server");
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
});

test("expired credentials on a remote host prompt local sign-in there and allow a host-bound retry", async ({ page, hosts }) => {
  await hosts.join();
  await page.goto("/");
  await page.getByRole("button", { name: /^Host:/ }).click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await expect(page.getByRole("button", { name: "Model: Server One" })).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("expired login");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: /Sign in to Server login on the host/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Retry prompt" }).click();
  await expect(page.getByText("Server received expired login")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  expect(await hosts.server.rpc("sessions.list")).toHaveLength(1);
});

test("a remote attachment stays bound to its host, including reload, loss and recovery", async ({ page, hosts }) => {
  await hosts.join();
  await page.goto("/");
  const host = page.getByRole("button", { name: /^Host:/ });
  await host.click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await expect(page.getByRole("button", { name: "Model: Server One" })).toBeVisible();
  const picking = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files" }).click();
  await (await picking).setFiles({name: "memo.txt", mimeType: "text/plain", buffer: Buffer.from("private bytes")});
  await expect(page.getByText("memo.txt", { exact: true }).first()).toBeVisible();
  await expect(host).toBeDisabled();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("read memo");
  await page.reload();
  await expect(message).toHaveValue("read memo");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await send.click();
  const reply = page.getByText("Server received read memo private bytes");
  await expect(reply).toBeVisible();
  await hosts.server.rpc("hosts.update", { sharing: false });
  await hosts.refresh();
  await expect(page.getByText(/Host is offline/)).toBeVisible();
  await message.fill("wait for host");
  await expect(send).toBeDisabled();
  await expect(host).toBeDisabled();
  await page.reload();
  await expect(message).toHaveValue("wait for host");
  await expect(page.getByText(/Host is offline/)).toBeVisible();
  await hosts.server.rpc("hosts.update", { sharing: true });
  await hosts.refresh();
  await expect(reply).toBeVisible();
  await send.click();
  await expect(page.getByText("Server received wait for host")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  expect(await hosts.server.rpc("sessions.list")).toHaveLength(1);
});

test("resume shows live host activity and only an active chat acknowledges it", async ({ page, hosts }) => {
  await hosts.join();
  const server = hosts.server;
  const session = { sessionId: "same" };
  for (const host of [server, hosts.laptop]) {
    await host.rpc("session.create", { ...session, loginId: "codex", cwd: host.home });
  }
  const { turnId } = await server.rpc<{ turnId: string }>("session.send", { ...session, clientMessageId: "a", text: "work" });
  await page.goto("/");
  const input = page.getByRole("textbox", { name: "Message" });
  await page.getByRole("button", { name: "Host: Laptop" }).click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await expect(page.getByRole("button", { name: "Model: Server One" })).toBeVisible();
  const open = async () => {
    await input.fill("/resume");
    await input.press("Enter");
  };
  await open();
  const recent = page.getByRole("dialog", { name: "Recent sessions" });
  const row = recent.getByRole("menuitem", { name: /Server · Server login/ });
  const working = row.getByRole("img", { name: "Working" });
  const unread = row.getByRole("img", { name: "Unread" });
  await expect(working).toBeVisible();
  await expect(working).toHaveText("");
  await expect(unread).toHaveCount(0);
  await server.rpc("session.create", { sessionId: "other", loginId: "codex", cwd: join(server.home, "checkout") });
  await expect(recent.getByRole("menuitem").first()).toHaveAccessibleName(/checkout/);
  await expect(row).toBeFocused();
  await expect(row).toHaveAttribute("data-active", "true");
  await server.rpc("session.interrupt", { ...session, turnId });
  await expect(working).toHaveCount(0);
  await expect(unread).toHaveCount(0);
  await server.rpc("session.send", { ...session, clientMessageId: "b", text: "done" });
  await expect(unread).toBeVisible();
  await expect(row).toBeFocused();
  const dot = (await unread.boundingBox())!;
  expect(dot.x + dot.width).toBeLessThan((await row.locator("time").boundingBox())!.x);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await recent.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/resume-activity.png" });
  await row.click();
  await expect(page.getByText("Server received done")).toBeVisible();
  await expect.poll(() => server.rpc("sessions.list")).toMatchObject([{ unread: false }, { unread: false }]);
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("button", { name: "Model: Server One" })).toBeVisible();
  await server.rpc("session.send", { ...session, clientMessageId: "c", text: "new" });
  await open();
  await expect(unread).toBeVisible();
  const { sequence } = await server.rpc<{sequence: number}>("session.subscribe", session);
  await server.rpc("session.markRead", { ...session, through: sequence });
  await expect(unread).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(page.locator("header .workspace-notices")).toHaveText("1");
  await page.keyboard.press("Escape");
  await expect(recent).toHaveCount(0);
});

test("working counts, stop, and approval use both host and session identity", async ({ page, hosts }) => {
  await hosts.join();
  for (const host of [hosts.laptop, hosts.server]) {
    await host.rpc("session.create", { sessionId: "same", loginId: "codex", cwd: host.home });
    await host.rpc("session.send", { sessionId: "same", clientMessageId: "one", text: "work" });
  }
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Message" });
  const recent = page.getByRole("dialog", { name: "Recent sessions" });
  const original = page.getByRole("button", { name: "unimux", exact: true });
  await expect(page.getByRole("button", { name: "Model: Laptop One" })).toBeVisible();
  await message.fill("/resume");
  await message.press("Enter");
  await recent.getByRole("menuitem", { name: /Laptop login/ }).click();
  await expect(original).toHaveAccessibleDescription(/1 working agent/);
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await page.getByRole("button", { name: "Host: Laptop" }).click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await expect(page.getByRole("button", { name: "Model: Server One" })).toBeVisible();
  await message.fill("/resume");
  await message.press("Enter");
  await recent.getByRole("menuitem", { name: /Server login/ }).click();
  await expect(original).toHaveAccessibleDescription(/2 working agents/);
  await page.reload();
  await expect(original).toHaveAccessibleDescription(/2 working agents/);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(original).toHaveAccessibleDescription(/1 working agent/);
  await expect.poll(() => hosts.server.rpc("sessions.list")).toMatchObject([{ status: "idle" }]);
  expect(await hosts.laptop.rpc("sessions.list")).toMatchObject([{ status: "running" }]);
  await message.fill("confirm");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "Allow on Server" }).click();
  await expect(page.getByText("Server received confirm")).toBeVisible();
  await expect(original).toHaveAccessibleDescription(/1 working agent/);
});

test("a lost remote creation and a lost send receipt survive separate reloads without duplicating work", async ({ page, hosts }) => {
  await hosts.join();
  const drop = ["session.create", "session.send"];
  await page.routeWebSocket(/\/rpc$/, socket => {
    const server = socket.connectToServer();
    let lost: number | undefined;
    socket.onMessage(message => {
      const packet = JSON.parse(String(message));
      if (drop.length && packet.method === drop[0]) lost = packet.id;
      server.send(message);
    });
    server.onMessage(message => {
      const packet = JSON.parse(String(message));
      if (lost !== undefined && packet.id === lost && !packet.error) {
        drop.shift();
        void socket.close();
        void server.close();
      } else socket.send(message);
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Host: Laptop" }).click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("once");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry send" });
  for (const remaining of [1, 0]) {
    await expect.poll(() => drop.length).toBe(remaining);
    await expect(retry).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Host: Server" })).toBeDisabled();
    await expect(retry).toBeEnabled();
    await retry.click();
  }
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Assistant" })).toHaveText(["Server received once"]);
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(1);
  expect(await hosts.server.rpc("sessions.list")).toHaveLength(1);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
});

test("a headless CLI opens a live remote diff, restored on the same host even after the agent closes", async ({ page, hosts }) => {
  const catalog = await hosts.join();
  const gitHosts: string[] = [];
  page.on("websocket", socket => {
    if (!socket.url().endsWith("/rpc")) return;
    let host = "local";
    socket.on("framesent", ({ payload }) => {
      const { method, params } = JSON.parse(String(payload));
      if (method === "hello" && params.hostId) host = params.hostId;
      if (method?.startsWith("git.")) gitHosts.push(host);
    });
  });
  const run = promisify(execFile);
  const cwd = join(hosts.server.home, "checkout");
  const file = join(cwd, "file.ts");
  await run("git", ["init", "-q"], { cwd });
  await writeFile(file, "staged\n");
  await run("git", ["add", "file.ts"], { cwd });
  await writeFile(file, "remoteChange\n");
  await page.goto("/?desktop");
  await page.getByRole("button", { name: "Host: Laptop" }).click();
  await page.getByRole("menuitemradio", { name: "Server" }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("open a diff");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Server received open a diff")).toBeVisible();
  const [session] = await hosts.server.rpc<{ id: string }[]>("sessions.list");
  const cli = async (...args: string[]) => {
    const entry = fileURLToPath(new URL("../../daemon/dist/src/cli/main.js", import.meta.url));
    const { stdout } = await run(process.execPath, [entry, ...args, "--json"], { cwd,
      env: { ...process.env, UNIMUX_SESSION_ID: session!.id, UNIMUX_DATA_DIR: join(hosts.server.home, ".unimux-test") },
    });
    return JSON.parse(stdout);
  };
  expect(await cli("identify")).toMatchObject([{ workspace: "home", window: "Laptop-main" }]);
  expect(await cli("open", "source", "--title", "Changes", "--from", "index", "--to", "workingTree")).toMatchObject({ workspace: "home" });
  const lines = page.locator(".source-viewer diffs-container");
  await expect(lines.getByText("remoteChange", { exact: true }).first()).toBeVisible();
  await writeFile(file, "liveChange\n");
  await expect(lines.getByText("liveChange", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "New tab in Changes pane" }).click();
  await expect(page.locator('.agent-window[data-active="true"]').getByRole("button", { name: "Host: Server" })).toBeEnabled();
  const close = page.getByRole("button", { name: "Close Agent", exact: true });
  await close.last().click();
  await close.click();
  await expect(close).toHaveCount(0);
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
  // Reload uses the last desktop save, which can follow the visible tab removal.
  await expect.poll(() => page.evaluate(() => {
    const board = JSON.parse(localStorage.getItem("desktop-board") ?? "{}");
    return Object.values(board.windows ?? {});
  })).toMatchObject([{ kind: "source", state: { hostId: catalog.peers[0]!.id } }]);
  await page.reload();
  await expect(lines.getByText("liveChange", { exact: true }).first()).toBeVisible();
  await hosts.server.rpc("hosts.update", { sharing: false });
  await hosts.refresh();
  await expect(page.locator(".source-viewer").getByRole("alert")).toContainText("Host is offline");
  await writeFile(file, "reconnectedChange\n");
  await hosts.server.rpc("hosts.update", { sharing: true });
  await hosts.refresh();
  await expect(lines.getByText("reconnectedChange", { exact: true }).first()).toBeVisible();
  expect(gitHosts.length).toBeGreaterThan(5);
  expect(new Set(gitHosts)).toEqual(new Set([catalog.peers[0]!.id]));
});
