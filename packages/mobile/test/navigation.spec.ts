import { expect, type Locator } from "@playwright/test";
import { test } from "./hosts";

type Point = [x: number, y: number, time: number];

function touch(target: Locator, type: string, [clientX, clientY, timeStamp]: Point) {
  return target.evaluate((el, { type, clientX, clientY, timeStamp }) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const points = [{ clientX, clientY }];
    Object.defineProperties(event, {
      touches: { value: type === "touchstart" || type === "touchmove" ? points : [] },
      changedTouches: { value: points },
      timeStamp: { value: timeStamp },
    });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  }, { type, clientX, clientY, timeStamp });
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
    [chat, [110, 250, 0], [330, 250, 80]],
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
