import { expect, type Page } from "@playwright/test";
import { test } from "./hosts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const capture = async (page: Page, name: string) => {
  if (!process.env.UNIMUX_VISUAL_AUDIT_DIR) return;
  await page.locator(".chat-page").evaluateAll(pages => Promise.allSettled(
    pages.flatMap(el => el.getAnimations().map(a => a.finished.then(() => null))),
  ));
  await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/" + name + ".png" });
};
const message = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });

async function keyboard(page: Page, height: number, duration = 0) {
  await page.evaluate(({ height, duration }) => {
    const { style } = document.body;
    style.setProperty("--keyboard-height", height + "px");
    style.setProperty("--keyboard-duration", duration + "s");
  }, { height, duration });
}

test("create on a selected host with its folder and model, then return to its chat list", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await button(page, "New chat").tap();
  await expect(button(page, "Model: Studio One")).toBeVisible();
  await expect(page.locator(".agent-context .provider-icon")).toHaveCSS("mask-repeat", "no-repeat");
  await capture(page, "new-chat");
  await button(page, "Model: Studio One").tap();
  await page.getByRole("menuitemradio", { name: /Studio Two/ }).tap();
  await button(page, "Folder: ~").tap();
  await expect(page.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  await capture(page, "folder");
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await expect(button(page, "Folder: checkout")).toBeVisible();
  await message(page).fill("A short question");
  await button(page, "Send").tap();
  await expect(page.getByText("Studio received A short question")).toBeVisible();
  await capture(page, "reply");
  expect(await hosts.studio.rpc("sessions.list")).toMatchObject([{ cwd: expect.stringContaining("checkout"), model: "Two" }]);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  await button(page, "Back to chats").tap();
  await page.getByRole("listitem").filter({ hasText: "checkout" }).getByRole("button").tap();
  await expect(page.getByText("Studio received A short question")).toBeVisible();
  await button(page, "Back to chats").tap();
  await button(page, "Host: studio").tap();
  await page.getByRole("menuitemradio", { name: "laptop" }).tap();
  await expect(page.getByText("No chats yet")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(0);
});

test("keep a draft and its files on the selected host across reload, loss and recovery", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("read memo");
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await expect(message(page)).toHaveValue("read memo");
  await expect(button(page, "Model: Studio One")).toBeVisible();
  const picking = page.waitForEvent("filechooser");
  await button(page, "Attach files").tap();
  const picker = await picking;
  expect(picker.isMultiple()).toBeTruthy();
  await picker.setFiles({ name: "memo.txt", mimeType: "text/plain", buffer: Buffer.from("private bytes") });
  await expect(page.getByText("memo.txt", { exact: true }).first()).toBeVisible();
  await expect(button(page, "Host: studio")).toBeDisabled();
  await page.reload();
  await expect(message(page)).toHaveValue("read memo");
  await button(page, "Send").tap();
  const reply = page.getByText("Studio received read memo private bytes");
  await expect(reply).toBeVisible();
  const composer = page.locator(".agent-composer");
  const transcript = page.getByRole("region", { name: "Conversation" });
  const layout = async () => [await composer.boundingBox(), await reply.boundingBox(), await transcript.boundingBox()];
  await expect(button(page, "Send")).toBeVisible();
  const before = await layout();
  await hosts.studio.rpc("hosts.update", { sharing: false });
  await hosts.read("refresh");
  await expect(page.getByRole("status").filter({ hasText: /Host is offline/ })).toBeVisible({ timeout: 10_000 });
  await capture(page, "offline-chat");
  expect(await layout()).toEqual(before);
  await expect(page.getByRole("button", { name: "Reconnect" })).toHaveCount(0);
  await expect(reply).toBeVisible();
  await message(page).fill("wait for host");
  await expect(button(page, "Send")).toBeDisabled();
  await page.reload();
  await expect(message(page)).toHaveValue("wait for host");
  await hosts.studio.rpc("hosts.update", { sharing: true });
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(reply).toBeVisible({ timeout: 10_000 });
  await button(page, "Send").tap();
  await expect(page.getByText("Studio received wait for host")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  expect(await hosts.studio.rpc("sessions.list")).toHaveLength(1);
});

test("brief interruptions keep the reader's place and never paint a retry notice", async ({ page, hosts }) => {
  await page.clock.install();
  const host = hosts.laptop;
  const session = { sessionId: "resume" };
  await host.rpc("session.create", { ...session, loginId: "codex", cwd: host.home });
  await host.rpc("session.send", { ...session, clientMessageId: "read", text: "A long message.\n\n".repeat(50) + "End of message" });
  await page.goto("/");
  await page.getByRole("listitem").getByRole("button").tap();
  const transcript = page.getByRole("region", { name: "Conversation" });
  await expect(transcript.getByText("End of message", { exact: true }).last()).toBeVisible();
  await expect(page.locator(".chat-page")).toHaveCSS("transform", "none");
  const top = () => transcript.evaluate(e => e.scrollTop);
  const shown = await page.evaluateHandle(() => {
    const messages: string[] = [];
    new MutationObserver(() => {
      const notice = document.querySelector(".connection-notice, .agent-feedback");
      if (notice) messages.push(notice.textContent ?? "");
    }).observe(document.body, { subtree: true, childList: true });
    return messages;
  });
  for (const offset of [-285, -562]) {
    // WebKit can suspend the page before the last scroll event is delivered.
    await transcript.evaluate((el, y) => {
      el.scrollTop = y;
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, offset);
    await expect(button(page, "New chat")).toBeDisabled();
    // Time spent in the background should not count as a slow reconnect.
    await page.clock.fastForward(30_000);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(button(page, "New chat")).toBeEnabled();
    await expect.poll(top).toBe(offset);
  }
  expect(await shown.jsonValue()).toEqual([]);
});

test("silent handoffs resubscribe to the same chat without replacing the draft or replaying messages", async ({ page, hosts }) => {
  const host = hosts.laptop;
  const session = { sessionId: "handoff" };
  await host.rpc("session.create", { ...session, loginId: "codex", cwd: host.home });
  await host.rpc("session.send", { ...session, clientMessageId: "initial", text: "first" });
  let connections = 0;
  page.on("websocket", socket => { if (socket.url().includes("/rpc/")) connections++; });
  await page.goto("/");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(page.getByText("Laptop received first")).toBeVisible();
  await message(page).fill("unsent");
  for (const [i, signal] of [true, false].entries()) {
    await hosts.stall();
    const text = "missed " + i;
    await host.rpc("session.send", { ...session, clientMessageId: text, text });
    const reply = page.getByText("Laptop received " + text);
    await expect(reply).toHaveCount(0);
    if (signal) await hosts.read("refresh");
    await expect(reply).toBeVisible({ timeout: signal ? 10_000 : 25_000 });
    await expect(message(page)).toHaveValue("unsent");
    await expect(button(page, "Send")).toBeEnabled();
    expect(connections).toBe(i + 2);
  }
  await button(page, "Send").tap();
  await expect(page.getByText("Laptop received unsent")).toBeVisible();
  await expect(page.getByText("Laptop received first")).toHaveCount(1);
  expect(await hosts.studio.rpc("sessions.list")).toEqual([]);
});

test("chat rows follow work, unread results and reads from other devices on the selected host", async ({ page, hosts }) => {
  await page.goto("/");
  await expect(page.getByText("No chats yet")).toBeVisible();
  const host = hosts.laptop;
  const session = { sessionId: "shared" };
  for (const remote of [host, hosts.studio]) {
    await remote.rpc("session.create", { ...session, loginId: "codex", cwd: remote.home });
    await remote.rpc("session.send", { ...session, clientMessageId: "first", text: "result" });
  }
  const row = page.getByRole("listitem").filter({ hasText: "Laptop" });
  const unread = row.getByRole("img", { name: "Unread" });
  await expect(unread).toBeVisible();
  const { sequence } = await host.rpc<{sequence: number}>("session.subscribe", session);
  await host.rpc("session.markRead", { ...session, through: sequence });
  await expect(unread).toHaveCount(0);
  await expect(row).toBeVisible();
  await host.rpc("session.send", { ...session, clientMessageId: "second", text: "again" });
  await host.rpc("session.create", { sessionId: "active", loginId: "codex", cwd: host.home + "/checkout" });
  await host.rpc("session.send", { sessionId: "active", clientMessageId: "work", text: "work" });
  const working = page.getByRole("listitem").getByRole("img", { name: "Working" });
  await expect(working).toBeVisible();
  await expect(unread).toBeVisible();
  for (const dot of [working, unread]) {
    const bounds = (await dot.boundingBox())!;
    const time = (await dot.locator("xpath=ancestor::*[@role='listitem']").locator("time").boundingBox())!;
    expect(bounds).toMatchObject({ width: 6, height: 6 });
    expect(time.x - (bounds.x + bounds.width)).toBeCloseTo(9, 0);
    expect(Math.abs(bounds.y + bounds.height / 2 - time.y - time.height / 2)).toBeLessThan(2);
  }
  await capture(page, "chat-activity");
  await row.getByRole("button").tap();
  await expect(page.getByText("Laptop received again")).toBeVisible();
  await expect.poll(() => host.rpc("sessions.list")).toMatchObject([{ unread: false }, { unread: false }]);
  expect(await hosts.studio.rpc("sessions.list")).toMatchObject([{ unread: true }]);
  await button(page, "Back to chats").tap();
  await expect(working).toBeVisible();
  await expect(unread).toHaveCount(0);
});

test("the compact chat header opens search in place and Cancel restores the list", async ({ page, hosts }) => {
  await hosts.laptop.rpc("session.create", { sessionId: "old", loginId: "codex", cwd: hosts.laptop.home + "/checkout" });
  await page.goto("/");
  const heading = page.getByRole("heading", { name: "unimux", exact: true });
  const search = page.getByRole("searchbox", { name: "Search chats" });
  const trigger = button(page, "Search chats");
  const row = page.getByRole("listitem").first();
  await expect(row).toBeVisible();
  await expect(heading).toBeVisible();
  expect(await heading.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeLessThanOrEqual(22);
  await expect(search).toHaveCount(0);
  const before = (await row.boundingBox())!.y;
  await trigger.tap();
  await expect(search).toBeFocused();
  await expect(heading).toHaveCount(0);
  expect((await row.boundingBox())!.y).toBeCloseTo(before, 0);
  await search.fill("missing");
  await expect(page.getByText("No matching chats")).toBeVisible();
  await capture(page, "list-search");
  await button(page, "Clear search").tap();
  await expect(search).toBeFocused();
  await expect(row).toBeVisible();
  await search.fill("missing");
  await button(page, "Cancel").tap();
  await expect(search).toHaveCount(0);
  await expect(row).toBeVisible();
  await expect(heading).toBeVisible();
  await trigger.tap();
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(trigger).toBeFocused();
});

test("resume a desktop chat, resolve a request, search and keep drafts separate across identical IDs", async ({ page, hosts }) => {
  for (const host of [hosts.laptop, hosts.studio]) {
    await host.rpc("session.create", { sessionId: "same", loginId: "codex", cwd: host.home });
    await host.rpc("session.send", { sessionId: "same", clientMessageId: "one", text: "confirm" });
  }
  await page.goto("/");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(button(page, "Allow on Laptop")).toBeVisible();
  await capture(page, "approve");
  await button(page, "Allow on Laptop").tap();
  await expect(page.getByText("Laptop received confirm")).toBeVisible();
  await message(page).fill("only laptop");
  await button(page, "Back to chats").tap();
  const search = page.getByRole("searchbox", { name: "Search chats" });
  await capture(page, "list");
  await button(page, "Search chats").tap();
  await expect(search).toBeFocused();
  await search.fill("nothing visible");
  await expect(page.getByText("No matching chats")).toBeVisible();
  await search.fill("laptop");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(message(page)).toHaveValue("only laptop");
  await button(page, "Back to chats").tap();
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(message(page)).toHaveValue("");
  await expect(button(page, "Allow on Studio")).toBeVisible();
  await expect(page.getByText("Laptop received confirm")).toHaveCount(0);
});

test("a work label stays centered in its tap area without covering the reply", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("confirm");
  await button(page, "Send").tap();
  await button(page, "Allow on Laptop").tap();
  const reply = page.getByText("Laptop received confirm");
  await expect(reply).toBeVisible();
  const details = page.getByRole("button", { name: /^Worked/ });
  await expect(details).toBeVisible();
  const hit = (await details.boundingBox())!;
  const label = (await details.locator(".agent-work-summary-label").boundingBox())!;
  const answer = (await reply.boundingBox())!;
  expect(hit.height).toBeGreaterThanOrEqual(44);
  expect(hit.y + hit.height).toBeLessThanOrEqual(answer.y);
  expect(label.y + label.height / 2).toBeCloseTo(hit.y + hit.height / 2, 0);
  const color = await details.evaluate(el => getComputedStyle(el).color);
  const arrow = details.locator(".agent-work-chevron");
  for (const expanded of [true, false]) {
    await details.tap();
    await expect(details).toHaveAttribute("aria-expanded", String(expanded));
    await expect(details).toHaveCSS("color", color);
    await expect(details.locator(".lucide-clock")).toBeVisible();
    await expect(arrow).toBeVisible();
    await expect(arrow).toHaveCSS("rotate", expanded ? "90deg" : "none");
  }
});

test("the keyboard leaves the composer and slash picker on screen, back restores a draft", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await button(page, "New chat").tap();
  await expect(button(page, "Model: Laptop One")).toBeVisible();
  await expect(page.locator(".chat-page")).toHaveCSS("transform", "none");
  for (const name of ["Attach files", "Model: Laptop One", "Host: laptop", "Folder: ~", "Send"]) {
    const target = button(page, name);
    await expect(target).toBeInViewport({ ratio: 1 });
    const { width, height } = (await target.boundingBox())!;
    expect(Math.min(width, height), name).toBeGreaterThanOrEqual(38);
  }
  await message(page).tap();
  await keyboard(page, 295);
  await message(page).fill("/folder");
  const option = page.getByRole("option", { name: /\/folder/ });
  await expect(option).toBeVisible();
  const composer = page.locator(".agent-composer");
  await expect.poll(async () => (await composer.boundingBox())!.y + (await composer.boundingBox())!.height).toBeLessThanOrEqual(345);
  await expect(option).toBeInViewport({ ratio: 1 });
  await option.tap();
  await button(page, "Run command").tap();
  await expect(page.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  const folder = page.getByRole("dialog", { name: "Choose folder" });
  const bottom = () => folder.evaluate(el => el.getBoundingClientRect().bottom);
  await expect.poll(bottom).toBeLessThanOrEqual(345);
  await keyboard(page, 0, .32);
  await expect.poll(bottom).toBeGreaterThan(480);
  await keyboard(page, 295);
  await expect.poll(bottom).toBeLessThanOrEqual(345);
  const search = page.getByRole("textbox", { name: "Search choose folder" });
  await search.fill("checkout");
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await message(page).fill("draft");
  await message(page).press("Enter");
  await expect(message(page)).toHaveValue("draft\n");
  await button(page, "Back to chats").tap();
  await page.getByRole("listitem").filter({ hasText: "draft" }).getByRole("button").tap();
  await expect(message(page)).toHaveValue("draft\n");
  await expect(button(page, "Folder: checkout")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
});

test("interactive keyboard moves only the bottom boundary, including cancellation and early release", async ({ page, hosts }) => {
  await hosts.laptop.rpc("session.create", { sessionId: "sizing", loginId: "codex", cwd: hosts.laptop.home });
  await hosts.laptop.rpc("session.send", {
    sessionId: "sizing", clientMessageId: "1", text: "One\n\nTwo\n\nThree\n\nFour\n\nFive",
  });
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--bottom", "34px");
    document.documentElement.style.setProperty("--top", "47px");
  });
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(page.getByText(/Laptop received One/)).toBeVisible();
  await message(page).fill("one\ntwo\nthree");
  await expect(page.locator(".chat-page")).toHaveCSS("transform", "none");
  const composer = page.locator(".agent-composer");
  const bottom = () => composer.evaluate(el => el.getBoundingClientRect().bottom);
  const resting = await bottom();
  const header = button(page, "Back to chats");
  const top = (await header.boundingBox())!.y;
  const transcript = page.locator(".agent-transcript");
  const overflow = () => transcript.evaluate(el => el.scrollHeight - el.clientHeight);
  await expect.poll(overflow).toBe(0);
  for (const height of [328, 256, 184, 264, 328, 233]) {
    await keyboard(page, height);
    expect(await bottom()).toBe(844 - height - 9);
    expect((await header.boundingBox())!.y).toBe(top);
    if (height === 328) await expect.poll(overflow).toBeGreaterThan(0);
  }
  await keyboard(page, 0, .32);
  const frames = await composer.evaluate(el => {
    const movement = document.getAnimations().find(a => a instanceof CSSTransition && a.transitionProperty === "bottom")!;
    const duration = Number(movement.effect!.getComputedTiming().endTime);
    const positions = [0, .25, .5, .75, 1].map(progress => {
      movement.currentTime = progress * duration;
      return el.getBoundingClientRect().bottom;
    });
    movement.finish();
    return positions;
  });
  expect(frames.at(-1)).toBe(resting);
  expect(frames.some(y => y > 844 - 233 - 9 && y < resting)).toBe(true);
  expect(frames).toEqual([...frames].sort((a, b) => a - b));
  await expect.poll(overflow).toBe(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await keyboard(page, 328, .3);
  expect(await bottom()).toBe(844 - 328 - 9);
  await keyboard(page, 0, .32);
  expect(await bottom()).toBe(resting);
  await expect(message(page)).toHaveValue("one\ntwo\nthree");
});

test("image previews use the signed host route, including byte ranges after reload", async ({ page, hosts }) => {
  const view = await hosts.read();
  const laptop = view.peers.find(p => p.name === "laptop")!;
  await page.goto("/");
  await button(page, "New chat").tap();
  const picking = page.waitForEvent("filechooser");
  await button(page, "Attach files").tap();
  const buffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iBsEAAAAASUVORK5CYII=", "base64");
  await (await picking).setFiles({ name: "photo.png", mimeType: "image/png", buffer });
  const preview = button(page, "View photo.png");
  await expect(preview).toBeVisible();
  await page.reload();
  const image = preview.locator("img");
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  const url = (await image.getAttribute("src"))!;
  expect(url.startsWith("http://127.0.0.1:" + view.port + "/hosts/" + laptop.id + "/media/")).toBeTruthy();
  const response = await page.request.get(url, { headers: { Range: "bytes=0-7" } });
  expect(response.status()).toBe(206);
  expect(await response.body()).toEqual(buffer.subarray(0, 8));
  await preview.tap();
  await button(page, "Close viewer").tap();
  await button(page, "Remove photo.png").tap();
  await expect(preview).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(view.token);
});

test("search reaches older conversations beyond the first page and stays on its host", async ({ page, hosts }) => {
  const host = hosts.laptop;
  await host.rpc("session.create", { sessionId: "old", loginId: "codex", cwd: host.home + "/checkout" });
  for (let n = 0; n < 103; n++) {
    await host.rpc("session.create", { sessionId: "n" + n, loginId: "codex", cwd: host.home });
  }
  await page.goto("/");
  const search = page.getByRole("searchbox", { name: "Search chats" });
  const list = page.getByRole("list", { name: "Chats" });
  await expect(page.getByRole("listitem")).toHaveCount(100);
  await list.evaluate(el => { el.scrollTop = 640; });
  await button(page, "New chat").tap();
  await button(page, "Back to chats").tap();
  await expect(list).toHaveJSProperty("scrollTop", 640);
  await button(page, "Search chats").tap();
  await search.fill("checkout");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(button(page, "Folder: checkout")).toBeVisible();
  await message(page).fill("old session");
  await button(page, "Send").tap();
  await expect(page.getByText("Laptop received old session")).toBeVisible();
  await button(page, "Back to chats").tap();
  await expect(search).toHaveValue("checkout");
  await button(page, "Clear search").tap();
  await expect(page.getByRole("listitem").first()).toContainText("checkout");
  expect(await hosts.studio.rpc("sessions.list")).toEqual([]);
});

test("a lost admission reply survives a cold reload and retries the same receipt once", async ({ page, hosts }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("dropped")) return;
    window.WebSocket = class extends WebSocket {
      private drop?: number;
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", event => {
          if (this.drop === undefined || JSON.parse(event.data).id !== this.drop) return;
          event.stopImmediatePropagation();
          sessionStorage.setItem("dropped", "true");
          this.close();
        });
      }
      override send(data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string" && data.startsWith("{")) {
          const message = JSON.parse(data);
          if (message.method === "session.send") this.drop = message.id;
        }
        super.send(data);
      }
    };
  });
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("do this once");
  await button(page, "Send").tap();
  await expect(button(page, "Retry send")).toBeVisible();
  await page.reload();
  await button(page, "Retry send").tap();
  await expect(button(page, "Retry send")).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Assistant" })).toHaveCount(1);
  await expect(page.getByText("Laptop received do this once")).toHaveCount(1);
  expect(await hosts.laptop.rpc("sessions.list")).toHaveLength(1);
});

test("return from suspension with the host's latest turn and queued work", async ({ page, hosts }) => {
  const stream = page.waitForEvent("websocket", socket => socket.url().includes("/rpc/"));
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("work");
  await button(page, "Send").tap();
  await expect(button(page, "Stop")).toBeVisible();
  await message(page).fill("do next");
  await button(page, "Queue follow-up").tap();
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toContainText("do next");
  const paused = (await stream).waitForEvent("close");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await paused;
  await expect(page.locator(".agent-feedback")).toHaveCount(0);
  const [session] = await hosts.laptop.rpc<{ id: string; turnId: string }[]>("sessions.list");
  await hosts.laptop.rpc("session.interrupt", { sessionId: session!.id, turnId: session!.turnId });
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(button(page, "Send next")).toBeVisible();
  await button(page, "Send next").tap();
  await expect(page.getByText("Laptop received do next")).toBeVisible();
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toHaveCount(0);
});

test("/resume opens the selected host's chat and /clear does not modify it", async ({ page, hosts }) => {
  await hosts.studio.rpc("session.create", { sessionId: "old", loginId: "codex", cwd: hosts.studio.home + "/checkout" });
  await hosts.studio.rpc("session.send", { sessionId: "old", clientMessageId: "1", text: "previously" });
  await page.goto("/");
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await button(page, "New chat").tap();
  await message(page).fill("/resume");
  await button(page, "Run command").tap();
  const recent = page.getByRole("dialog", { name: "Recent sessions" });
  await expect(recent.getByRole("menuitem")).toBeVisible();
  await capture(page, "resume-mobile");
  await recent.getByRole("textbox").fill("check");
  await recent.getByRole("menuitem", { name: /checkout/ }).tap();
  await expect(page.getByText("Studio received previously")).toBeVisible();
  await message(page).fill("/clear");
  await button(page, "Run command").tap();
  await expect(button(page, "Folder: checkout")).toBeEnabled();
  await expect(page.getByText("Studio received previously")).toHaveCount(0);
  await message(page).fill("new chat");
  await button(page, "Send").tap();
  await expect(page.getByText("Studio received new chat")).toBeVisible();
  expect(await hosts.studio.rpc("sessions.list")).toHaveLength(2);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
});

test("a failed local checkpoint blocks the send until the draft can be saved", async ({ page, hosts }) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key: string, value: string) {
      if (key.includes(".draft.") && value.includes('"pending"') && !sessionStorage.getItem("space")) {
        throw new DOMException("No space", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("save first");
  await button(page, "Send").tap();
  await expect(page.getByRole("alert").filter({ hasText: "Cannot save" })).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  await page.evaluate(() => sessionStorage.setItem("space", "available"));
  await button(page, "Retry send").tap();
  await expect(page.getByText("Laptop received save first")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toHaveLength(1);
});

test("blocked draft storage still allows navigation and preserves the in-memory draft", async ({ page, hosts }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key.endsWith(".current")) throw new DOMException("Unavailable", "SecurityError");
      return get.call(this, key);
    };
  });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText(/draft/i);
  await button(page, "New chat").tap();
  await message(page).fill("private note");
  await page.evaluate(() => {
    Storage.prototype.removeItem = () => { throw new DOMException("Unavailable", "SecurityError"); };
  });
  await button(page, "Back to chats").tap();
  await expect(page.getByRole("listitem")).toContainText("private note");
  await expect(page.getByRole("alert")).toContainText(/draft/i);
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(message(page)).toHaveValue("private note");
  expect(errors).toEqual([]);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
});

test("every draft for a session stays reachable after a temporary storage outage", async ({ page, hosts }) => {
  await hosts.laptop.rpc("session.create", { sessionId: "shared", loginId: "codex", cwd: hosts.laptop.home });
  await page.goto("/");
  const rows = page.getByRole("listitem");
  const back = button(page, "Back to chats");
  for (const text of ["first edit", "second edit"]) {
    await expect(rows).toHaveCount(1);
    await rows.getByRole("button").tap();
    await message(page).fill(text);
    await back.tap();
    await expect(back).toHaveCount(0);
    if (text === "first edit") {
      await page.addInitScript(() => {
        const read = Storage.prototype.getItem;
        Storage.prototype.getItem = function(key) {
          if (key.endsWith(".current") && !sessionStorage.getItem("failed")) {
            sessionStorage.setItem("failed", "true");
            throw new DOMException("Temporary outage", "SecurityError");
          }
          return read.call(this, key);
        };
      });
    }
    await page.reload();
  }
  await expect(rows).toHaveCount(2);
  const edits: string[] = [];
  for (const row of await rows.all()) {
    await row.getByRole("button").tap();
    edits.push(await message(page).inputValue());
    await back.tap();
    await expect(back).toHaveCount(0);
  }
  expect(edits.sort()).toEqual(["first edit", "second edit"]);
});

test("a host switch keeps the latest unsaved draft in memory after a storage failure", async ({ page, hosts }) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.includes(".draft.") && value.includes("new edit") && !sessionStorage.getItem("space")) {
        throw new DOMException("No space", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("original");
  await message(page).fill("new edit");
  await expect(page.getByRole("alert").filter({ hasText: "Cannot save" })).toBeVisible();
  await button(page, "Back to chats").tap();
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await expect(page.getByText("No chats yet")).toBeVisible();
  await button(page, "Host: studio").tap();
  await page.getByRole("menuitemradio", { name: "laptop" }).tap();
  await expect(page.getByRole("listitem")).toContainText("new edit");
  await page.evaluate(() => sessionStorage.setItem("space", "available"));
  await page.getByRole("listitem").getByRole("button").tap();
  await page.reload();
  await expect(message(page)).toHaveValue("new edit");
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
});

test("optional composer preferences cannot turn a successful send into a failure", async ({ page, hosts }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("unimux.host.")) throw new DOMException("No space", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
  await page.goto("/");
  await button(page, "New chat").tap();
  await button(page, "Model: Laptop One").tap();
  await page.getByRole("menuitemradio", { name: /Laptop Two/ }).tap();
  await message(page).fill("save only the draft");
  await button(page, "Send").tap();
  await expect(page.getByText("Laptop received save only the draft")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(await hosts.laptop.rpc("sessions.list")).toMatchObject([{ model: "Two" }]);
});
