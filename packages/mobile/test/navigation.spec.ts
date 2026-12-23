import { expect, test as browserTest, type Locator, type Page } from "@playwright/test";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol";
import { test } from "./hosts";

type Point = [x: number, y: number, time: number];

function touch(target: Locator, type: string, [clientX, clientY, timeStamp]: Point, cancelable = true) {
  return target.evaluate((el, { type, clientX, clientY, timeStamp, cancelable }) => {
    const event = new Event(type, { bubbles: true, cancelable });
    const points = [{ clientX, clientY }];
    Object.defineProperties(event, {
      touches: { value: type === "touchstart" || type === "touchmove" ? points : [] },
      changedTouches: { value: points },
      timeStamp: { value: timeStamp },
    });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  }, { type, clientX, clientY, timeStamp, cancelable });
}

const left = (el: Locator) => el.evaluate(node => node.getBoundingClientRect().left);

test("interactive back follows the finger, reverses and releases the chat list", async ({ page, hosts }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New chat" }).tap();
  const chat = page.locator(".chat-page");
  const list = page.locator(".chat-list");
  await expect.poll(() => left(chat)).toBe(0);
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("keep this draft");
  for (const [target, start, move] of [
    [chat, [330, 250, 0], [110, 250, 80]],
    [chat, [12, 250, 0], [23, 310, 80]],
    [input, [18, 665, 0], [223, 675, 80]],
  ] as const) {
    await touch(target, "touchstart", [...start]);
    expect(await touch(target, "touchmove", [...move])).toBe(false);
    await touch(target, "touchend", [...move]);
  }
  // The first sample can already be diagonal when the finger is moving quickly.
  await touch(chat, "touchstart", [8, 365, 100]);
  expect(await touch(chat, "touchmove", [212, 391, 300])).toBe(true);
  expect(await left(chat)).toBeCloseTo(204, 0);
  const behind = await left(list);
  expect(behind).toBeLessThan(0);
  await touch(chat, "touchmove", [160, 390, 335]);
  expect(await left(list)).toBeLessThan(behind);
  await touch(chat, "touchend", [160, 390, 342]);
  await expect.poll(() => left(chat)).toBe(0);
  await expect(input).toHaveValue("keep this draft");

  await touch(chat, "touchstart", [10, 365, 400]);
  await touch(chat, "touchmove", [260, 365, 500]);
  await touch(chat, "touchcancel", [260, 365, 505]);
  await expect.poll(() => left(chat)).toBe(0);
  await touch(chat, "touchstart", [10, 365, 600]);
  await touch(chat, "touchmove", [230, 386, 830]);
  await touch(chat, "touchend", [230, 386, 850]);
  await expect(chat).toHaveCount(0);
  expect(await left(list)).toBe(0);
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(input).toHaveValue("keep this draft");
});

test("a right swipe anywhere returns to chats without taking over code, text editing or vertical scrolling", async ({ page, hosts }) => {
  const host = hosts.laptop;
  await host.rpc("session.create", { sessionId: "old", loginId: "codex", cwd: host.home });
  await host.rpc("session.send", { sessionId: "old", clientMessageId: "1", text: "\n\n```\n" + "long".repeat(90) + "\n```" });
  await page.goto("/");
  await page.getByRole("listitem").getByRole("button").tap();
  const chat = page.locator(".chat-page");
  const list = page.locator(".chat-list");
  const transcript = chat.locator(".agent-transcript");
  const input = chat.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("draft after swipe");
  await expect.poll(() => left(chat)).toBe(0);
  for (const [target, y] of [[input, 311], [transcript.locator("pre.scroll-x").first(), 302], [transcript, 570]] as const) {
    await touch(target, "touchstart", [96, 300, 0]);
    expect(await touch(target, "touchmove", [295, y, 160])).toBe(false);
    await touch(target, "touchend", [295, y, 199]);
  }
  await touch(transcript, "touchstart", [94, 320, 0]);
  expect(await touch(transcript, "touchmove", [200, 328, 170])).toBe(true);
  expect(await left(chat)).toBeCloseTo(106, 0);
  expect(await left(list)).toBeLessThan(0);
  await touch(transcript, "touchmove", [132, 325, 230]);
  await touch(transcript, "touchend", [132, 325, 240]);
  await expect.poll(() => left(chat)).toBe(0);
  await touch(transcript, "touchstart", [98, 313, 300]);
  await touch(transcript, "touchmove", [326, 326, 520]);
  await touch(transcript, "touchend", [326, 326, 530]);
  await expect(chat).toHaveCount(0);
  await expect(page.getByRole("listitem")).toContainText("Draft");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(input).toHaveValue("draft after swipe");
});

test("reduced motion keeps navigation and settings usable without transitions", async ({ page, hosts }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "New chat" }).tap();
  const chat = page.locator(".chat-page");
  expect(await chat.evaluate(node => node.getAnimations().length)).toBe(0);
  await touch(chat, "touchstart", [12, 305, 0]);
  await touch(chat, "touchmove", [195, 312, 250]);
  await touch(chat, "touchend", [195, 312, 255]);
  await expect(chat).toHaveCount(0);
  await page.getByRole("button", { name: "Settings" }).tap();
  expect(await page.getByRole("dialog").evaluate(node => node.getAnimations().length)).toBe(0);
  await page.getByRole("button", { name: "Done" }).tap();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

function listRequests(page: Page) {
  let count = 0;
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    if (typeof payload === "string" && payload.startsWith("{") && JSON.parse(payload).method === "sessions.list") count++;
  }));
  return () => count;
}

test("a pull dismisses the search keyboard before the next pull can refresh", async ({ page, hosts }) => {
  const requests = listRequests(page);
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  await expect(list.getByText("No chats yet")).toBeVisible();
  await page.getByRole("button", { name: "Search chats" }).tap();
  const pull = async (height: number) => {
    await page.evaluate(h => document.body.style.setProperty("--keyboard-height", h + "px"), height);
    await touch(list, "touchstart", [195, 285, 0]);
    const claimed = await touch(list, "touchmove", [195, 485, 150]);
    await touch(list, "touchend", [195, 485, 200]);
    return claimed;
  };
  expect(await pull(328)).toBe(false);
  expect(hosts.feedback).toEqual([]);
  expect(requests()).toBe(1);
  expect(await pull(0)).toBe(true);
  await expect.poll(requests).toBe(2);
  await expect.poll(() => hosts.feedback).toEqual(["prepare", "impact"]);
});

browserTest("a cold start with no reachable hosts still offers pull to discover", async ({ page }) => {
  const peer = { id: "00000000-0000-4000-8000-000000000001", version: PROTOCOL_VERSION, homeDirectory: "/home/me", name: "laptop", online: false };
  let available = false;
  await page.exposeFunction("native", (_: string, { action }: { action?: string }) => {
    if (action === "refresh") available = true;
    return { state: "connected", peers: available ? [peer] : [], owner: "test:phone", port: 41512, token: "test" };
  });
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, "native") } } });
    localStorage.setItem("unimux.mobile.tailscale", "on");
  });
  await page.goto("/");
  const empty = page.getByRole("heading", { name: "No hosts found" });
  await expect(empty).toBeVisible();
  await touch(empty, "touchstart", [110, 250, 0]);
  expect(await touch(empty, "touchmove", [110, 470, 140])).toBe(true);
  await touch(empty, "touchend", [110, 470, 165]);
  await expect(page.getByText(peer.name, { exact: true })).toBeVisible();
});

test("offline status never moves the chat list and pulling still wakes discovery", async ({ page, hosts }) => {
  const host = hosts.laptop;
  await host.rpc("session.create", { sessionId: "saved", loginId: "codex", cwd: host.home });
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  const row = list.getByRole("listitem").first();
  await expect(row).toBeVisible();
  const before = await row.boundingBox();
  await host.rpc("hosts.update", { sharing: false });
  await hosts.read("refresh");
  const notice = page.getByRole("status").filter({ hasText: /Host is offline/ });
  await expect(notice).toBeVisible({ timeout: 10_000 });
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/offline-list.png" });
  expect(await row.boundingBox()).toEqual(before);
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New chat" })).toBeDisabled();
  const pull = async () => {
    const requests = hosts.refreshes();
    await touch(list, "touchstart", [110, 260, 0]);
    expect(await touch(list, "touchmove", [110, 470, 140])).toBe(true);
    await touch(list, "touchend", [110, 470, 165]);
    await expect.poll(hosts.refreshes).toBeGreaterThan(requests);
    await expect.poll(() => row.boundingBox()).toEqual(before);
  };
  await pull();
  await expect(notice).toBeVisible();
  await host.rpc("session.create", { sessionId: "during", loginId: "codex", cwd: host.home });
  await host.rpc("hosts.update", { sharing: true });
  await pull();
  await expect(notice).toHaveCount(0);
  await expect(list.getByRole("listitem")).toHaveCount(2);
  expect(hosts.feedback).toEqual(["prepare", "impact", "prepare", "impact"]);
});

test("pulling during a hung handshake starts another attempt and leaves healthy sockets alone", async ({ page, hosts }) => {
  await page.addInitScript(() => {
    let attempt = 0;
    window.WebSocket = class extends WebSocket {
      override send(data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string" && data.startsWith("{") && JSON.parse(data).method === "hello") {
          if (++attempt === 1) return;
        }
        super.send(data);
      }
    };
  });
  const sockets: string[] = [];
  page.on("websocket", socket => { if (socket.url().includes("/rpc/")) sockets.push(socket.url()); });
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  const notice = page.getByRole("status").filter({ hasText: "Reconnecting…" });
  await expect(notice).toBeVisible();
  const pull = async () => {
    await touch(list, "touchstart", [110, 260, 0]);
    await touch(list, "touchmove", [110, 470, 140]);
    await touch(list, "touchend", [110, 470, 165]);
    await expect(page.locator(".refresh-viewport")).not.toHaveAttribute("aria-busy", "true");
  };
  await pull();
  await expect(list.getByText("No chats yet")).toBeVisible({ timeout: 2_000 });
  await expect(notice).toHaveCount(0);
  await pull();
  await expect.poll(() => hosts.feedback).toEqual(["prepare", "impact", "prepare", "impact"]);
  expect(sockets).toHaveLength(2);
});

test("pulling at the top gives one light tap and refreshes the selected host on release", async ({ page, hosts }) => {
  const requests = listRequests(page);
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  const top = () => list.evaluate(el => el.getBoundingClientRect().top);
  await expect(list.getByText("No chats yet")).toBeVisible();
  const rest = await top();
  for (const host of [hosts.laptop, hosts.studio]) {
    await host.rpc("session.create", { sessionId: "new", loginId: "codex", cwd: host.home + "/checkout" });
  }
  await expect(list.getByRole("listitem")).toHaveCount(1);
  expect(requests()).toBe(1);
  const start = () => touch(list, "touchstart", [195, 285, 0]);
  const pull = (dy: number) => touch(list, "touchmove", [195, 285 + dy, 150]);
  const release = (dy: number) => touch(list, "touchend", [195, 285 + dy, 200]);

  await start();
  await touch(list, "touchmove", [195, 285, 5]);
  expect(await pull(45)).toBe(true);
  expect(await top()).toBeGreaterThan(rest);
  expect(await top()).toBeLessThan(rest + 45);
  await release(45);
  await expect.poll(top).toBe(rest);
  expect(hosts.feedback).toEqual(["prepare"]);
  expect(requests()).toBe(1);

  await start();
  await pull(160);
  await pull(180);
  await pull(65);
  await touch(list, "touchmove", [195, 437, 180], false);
  await expect.poll(() => hosts.feedback).toEqual(["prepare", "prepare", "impact"]);
  expect(requests()).toBe(1);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/pull.png" });
  await release(152);
  await expect.poll(requests).toBe(2);
  await expect(list.getByRole("listitem")).toHaveCount(1, { timeout: 3000 });
  await expect(list.getByRole("listitem")).toContainText("checkout");
  await expect.poll(top).toBe(rest);
  await list.getByRole("button").tap();
  await expect(page.getByRole("button", { name: "Model: Laptop One" })).toBeVisible();
});

test("scrolling, cancelling and backing off a pull leave the list alone", async ({ page, hosts }) => {
  const requests = listRequests(page);
  const host = hosts.laptop;
  for (let n = 0; n < 14; n++) {
    await host.rpc("session.create", { sessionId: "n" + n, loginId: "codex", cwd: host.home });
  }
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  const row = list.getByRole("button").first();
  await expect(list.getByRole("listitem")).toHaveCount(14);
  for (const [scroll, x, y] of [[80, 110, 530], [0, 110, 170], [0, 310, 345]] as const) {
    await list.evaluate((el, value) => { el.scrollTop = value; }, scroll);
    await touch(list, "touchstart", [110, 300, 0]);
    expect(await touch(list, "touchmove", [x, y, 150])).toBe(false);
    await touch(list, "touchend", [x, y, 160]);
  }
  expect(hosts.feedback).toEqual([]);
  const rest = await row.evaluate(el => el.getBoundingClientRect().top);
  for (const end of ["touchcancel", "touchend"]) {
    await touch(row, "touchstart", [110, 260, 0]);
    expect(await touch(row, "touchmove", [110, 450, 140])).toBe(true);
    if (end === "touchend") await touch(row, "touchmove", [110, 290, 210]);
    await touch(row, end, [110, 290, 220]);
    await expect.poll(() => row.evaluate(el => el.getBoundingClientRect().top)).toBe(rest);
  }
  await expect(list.getByRole("listitem")).toHaveCount(14);
  expect(requests()).toBe(1);
  expect(hosts.feedback).toEqual(["prepare", "impact", "prepare", "impact"]);
});

test("a slow pull keeps its spinner and cannot start a second request", async ({ page, hosts }) => {
  await page.addInitScript(() => {
    let requests = 0;
    window.WebSocket = class extends WebSocket {
      override send(data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string" && data.startsWith("{") &&
            JSON.parse(data).method === "sessions.list" && ++requests === 2) {
          window.addEventListener("continue-list", () => super.send(data), { once: true });
          return;
        }
        super.send(data);
      }
    };
  });
  await page.goto("/");
  const list = page.getByRole("list", { name: "Chats" });
  await expect(list.getByText("No chats yet")).toBeVisible();
  const pull = async () => {
    await touch(list, "touchstart", [135, 215, 0]);
    const handled = await touch(list, "touchmove", [135, 405, 140]);
    await touch(list, "touchend", [135, 405, 155]);
    return handled;
  };
  expect(await pull()).toBe(true);
  const spinner = page.locator(".refresh-spinner");
  await expect(spinner).toHaveCSS("opacity", "1");
  await list.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished.then(() => null))));
  expect(await pull()).toBe(false);
  await hosts.laptop.rpc("session.create", { sessionId: "fresh", loginId: "codex", cwd: hosts.laptop.home });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("continue-list")));
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(spinner).toHaveCSS("opacity", "0");
  expect(hosts.feedback).toEqual(["prepare", "impact"]);
});
