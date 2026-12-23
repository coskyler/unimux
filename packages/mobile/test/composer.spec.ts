import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { ProviderOption } from "@unimux/daemon-protocol";
import { test } from "./hosts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const options: ProviderOption[] = [
  { id: "reason", name: "Effort", role: "reasoning", type: "select", defaultValue: "medium",
    choices: [{ id: "medium", name: "Medium" }, { id: "high", name: "High" }] },
  { id: "approval", name: "Permissions", role: "permissions", type: "select", defaultValue: "ask",
    choices: [{ id: "ask", name: "Ask first" }, { id: "review", name: "Review" }] },
  { id: "tier", name: "Speed", role: "speed", type: "select", defaultValue: "standard",
    choices: [{ id: "standard", name: "Standard" }, { id: "fast", name: "Fast" }] },
  { id: "planner", name: "Plan mode", role: "mode", type: "toggle", icon: "list-checks" },
];

// Exercise arbitrary provider catalogs without changing the shared test daemon.
async function catalog(page: Page, config: ProviderOption[]) {
  await page.addInitScript(config => {
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", event => {
          if (typeof event.data !== "string" || !event.data.includes('"models"')) return;
          const reply = JSON.parse(event.data);
          const model = reply.result?.models?.[0];
          if (!model) return;
          model.name = "Sample Pro";
          model.options = config;
          Object.defineProperty(event, "data", { value: JSON.stringify(reply) });
        });
      }
    };
  }, config);
  await page.goto("/");
  await button(page, "New chat").tap();
  await expect(button(page, "Model: Sample Pro Medium")).toBeVisible();
  await expect(page.locator(".chat-page")).toHaveCSS("transform", "none");
}

async function twoRows(page: Page) {
  const tools = page.locator(".agent-composer-tools");
  const rows = await tools.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const buttons = Array.from(el.querySelectorAll("button")).map(node => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { name: node.getAttribute("aria-label"), row: Math.round(top + height / 2),
        fits: left >= bounds.left && right <= bounds.right && top >= bounds.top && bottom <= bounds.bottom,
        width, height, option: !!node.closest(".agent-context") };
    });
    return { buttons, scroll: [el, el.querySelector(".agent-context")!].map(e => e.scrollWidth - e.clientWidth) };
  });
  expect(rows.scroll).toEqual([0, 0]);
  const lines = [...new Set(rows.buttons.map(b => b.row))].sort((a, b) => a - b);
  expect(lines, JSON.stringify(rows.buttons)).toHaveLength(2);
  for (const b of rows.buttons) {
    expect(b.fits, b.name ?? "").toBe(true);
    expect(Math.min(b.width, b.height), b.name ?? "").toBeGreaterThanOrEqual(44);
    expect(b.row, b.name ?? "").toBe(lines[b.option ? 1 : 0]);
  }
  await expect(tools).toBeInViewport({ ratio: 1 });
}

test("the compact composer keeps the send arrow unfilled and grows only as the draft wraps", async ({ page, hosts }) => {
  await catalog(page, options);
  const composer = page.locator(".agent-composer");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const send = button(page, "Send");
  const height = async () => (await composer.boundingBox())!.height;
  const resting = await height();
  expect(resting).toBeLessThanOrEqual(122);
  const ghost = await button(page, "Attach files").evaluate(el => getComputedStyle(el).backgroundColor);
  await expect(send).toHaveCSS("background-color", ghost);
  await input.fill("Review the latest changes");
  await expect(send).toBeEnabled();
  await expect(send).toHaveCSS("background-color", ghost);
  expect(await height()).toBe(resting);
  await twoRows(page);
  await input.fill("Review the latest changes\nand summarize them");
  expect(await height()).toBeGreaterThan(resting);
  await input.clear();
  expect(await height()).toBe(resting);
});

test("model settings get a second row with no sideways scrolling, including long folder names", async ({ page, hosts }) => {
  const folder = "a-long-folder-name-that-would-push-the-send-button-offscreen";
  await mkdir(join(hosts.laptop.home, folder));
  await catalog(page, options);
  await button(page, "Folder: ~").tap();
  await page.getByRole("menuitem", { name: folder }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await expect(button(page, "Folder: " + folder)).toBeVisible();
  for (const width of [320, 375, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await twoRows(page);
    const effort = button(page, "Model: Sample Pro Medium").getByText("Medium", { exact: true });
    await expect(effort).toBeVisible({ timeout: 1500 });
    expect(await effort.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
      await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/composer-" + width + ".png" });
    }
  }
  await expect(button(page, "More model settings")).toHaveCount(0);
  await button(page, "Model: Sample Pro Medium").tap();
  await page.getByRole("menuitemradio", { name: "Sample Pro" }).tap();
  await page.getByRole("menuitemradio", { name: "High" }).tap();
  await expect(button(page, "Model: Sample Pro High")).toBeVisible();
  await button(page, "Permissions: Ask first").tap();
  await page.getByRole("menuitemradio", { name: "Review" }).tap();
  await expect(button(page, "Permissions: Review")).toBeVisible();
  await button(page, "Speed: Standard").tap();
  await page.getByRole("menuitemradio", { name: "Fast" }).tap();
  await expect(button(page, "Speed: Fast")).toBeVisible();
  await button(page, "Plan mode").tap();
  await expect(button(page, "Plan mode")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Connections").tap();
  await expect(page.getByRole("dialog", { name: "Connections" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a provider with additional settings keeps its toggles and choices accessible", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await catalog(page, [...options, { id: "format", type: "select", name: "Format", defaultValue: "short",
    choices: [{ id: "short", name: "Short" }, { id: "long", name: "Long" }] },
    { id: "extra", type: "toggle", name: "Additional capability" }]);
  const more = button(page, "More model settings");
  await twoRows(page);
  await more.tap();
  await page.getByRole("menuitem", { name: /Additional capability/ }).tap();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await more.tap();
  await expect(page.getByRole("menuitem", { name: /Additional capability.*On/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /Format/ }).tap();
  await button(page, "Back to model settings").tap({ timeout: 1500 });
  await page.getByRole("menuitem", { name: /Format/ }).tap();
  await page.getByRole("menuitemradio", { name: "Long" }).tap();
  await more.tap();
  await expect(page.getByRole("menuitem", { name: /Format.*Long/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("active turns fit stop, queue and send above the model row on a small phone", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await button(page, "New chat").tap();
  await page.getByRole("textbox", { name: "Message" }).fill("work");
  await button(page, "Send").tap();
  await expect(button(page, "Stop")).toBeVisible();
  await expect(button(page, "Queue follow-up")).toBeVisible();
  await page.evaluate(() => document.body.style.setProperty("--keyboard-height", "295px"));
  await twoRows(page);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/composer-busy.png" });
  await button(page, "Stop").tap();
  await expect(button(page, "Stop")).toHaveCount(0);
});

async function finger(page: Page, name: string, type: "touchstart" | "touchmove" | "touchend" | "touchcancel", dy = 0) {
  return button(page, name).evaluate((el, { type, dy }) => {
    const target = el.getBoundingClientRect();
    const touch = { identifier: 1, target: el, clientX: target.x + 12, clientY: target.y + 12 + dy };
    const touches = type === "touchend" || type === "touchcancel" ? [] : [touch];
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches, changedTouches: [touch] });
    return !el.dispatchEvent(event);
  }, { type, dy });
}

test("touch hints toggle on information and dismiss outside without taking the next tap", async ({ page, hosts }) => {
  await catalog(page, options);
  const meter = page.getByRole("progressbar", { name: "Context window utilization" });
  const tip = page.getByRole("tooltip");
  await expect(meter).toBeVisible();
  expect((await meter.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await meter.tap({ position: { x: 8, y: 5 } });
  await expect(tip).toContainText(/context/i);
  await expect(meter).toHaveAttribute("aria-describedby", (await tip.getAttribute("id"))!);
  await meter.tap();
  await expect(tip).toHaveCount(0);
  await meter.tap();
  await expect(tip).toBeVisible();
  await button(page, "Plan mode").tap();
  await expect(tip).toHaveCount(0);
  await expect(button(page, "Plan mode")).toHaveAttribute("aria-pressed", "true");
  expect(hosts.feedback).toEqual([]);
});

test("holding a touch action previews its label without toggling, submitting or opening a menu", async ({ page, hosts }) => {
  await catalog(page, options);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("stay a draft");
  const tip = page.getByRole("tooltip");
  const hints = [
    ["Plan mode", "Plan mode: Off"], ["Permissions: Ask first", "Permissions: Ask first"],
    ["Send", "Send"], ["Attach files", "Attach files"], ["Host: laptop", "Host: laptop"],
  ] as const;
  for (const [name, label] of hints) {
    await finger(page, name, "touchstart");
    await expect(tip).toHaveCount(0);
    await expect(tip).toHaveText(label);
    expect(await finger(page, name, "touchend")).toBe(true);
    await expect(tip).toHaveCount(0);
  }
  await expect(message).toHaveValue("stay a draft");
  await expect(button(page, "Plan mode")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(hosts.feedback.filter(event => event === "impact")).toHaveLength(hints.length);
  await button(page, "Permissions: Ask first").tap();
  await expect(page.getByRole("menuitemradio", { name: "Review" })).toBeVisible();
});

test("dragging, cancellation and leaving a chat disarm touch hints", async ({ page, hosts }) => {
  await catalog(page, options);
  const tip = page.getByRole("tooltip");
  await finger(page, "Plan mode", "touchstart");
  await finger(page, "Plan mode", "touchmove", 24);
  await page.waitForTimeout(600);
  await expect(tip).toHaveCount(0);
  await finger(page, "Plan mode", "touchend");
  expect(hosts.feedback).toEqual([]);
  await finger(page, "Plan mode", "touchstart");
  await expect(tip).toBeVisible();
  await finger(page, "Plan mode", "touchcancel");
  await expect(tip).toHaveCount(0);
  await finger(page, "Plan mode", "touchstart");
  await button(page, "Back to chats").tap();
  await expect(page.locator(".chat-page")).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(hosts.feedback).toEqual(["impact"]);
});
