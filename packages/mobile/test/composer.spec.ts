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

const withUltracode: ProviderOption[] = [...options, { id: "ultracode", name: "Ultracode", type: "toggle", icon: "code-xml" }];

// Exercise arbitrary provider catalogs without changing the shared test daemon.
async function catalog(page: Page, config: ProviderOption[], modelLabel = "Sample Pro Medium") {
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
  await expect(button(page, "Model: " + modelLabel)).toBeVisible();
  await expect(page.locator(".chat-page")).toHaveCSS("transform", "none");
}

async function twoRows(page: Page) {
  const tools = page.locator(".agent-composer-tools");
  const rows = await tools.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const controls = Array.from(el.querySelectorAll("button, [role=progressbar]"));
    const buttons = controls.filter(node => node.getClientRects().length).map(node => {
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
    expect(Math.min(b.width, b.height), b.name ?? "").toBeGreaterThanOrEqual(38);
    expect(b.row, b.name ?? "").toBe(lines[b.option ? 1 : 0]);
  }
  await expect(tools).toBeInViewport({ ratio: 1 });
}

test("unknown effort stays unselected until a real level is chosen", async ({ page, hosts }) => {
  await catalog(page, [{ id: "reason", name: "Effort", role: "reasoning", type: "select",
    choices: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] }], "Sample Pro");
  await expect(button(page, "Model: Sample Pro")).toHaveCSS("column-gap", "4px");
  await button(page, "Model: Sample Pro").tap();
  await page.getByRole("menuitemradio", { name: "Sample Pro" }).tap();
  const picker = page.getByRole("dialog", { name: "Effort" });
  await expect(picker.getByRole("menuitemradio")).toHaveCount(2);
  await expect(picker.getByRole("menuitemradio", { checked: true })).toHaveCount(0);
  await picker.getByRole("menuitemradio", { name: "High" }).tap();
  await expect(button(page, "Model: Sample Pro High")).toHaveCSS("column-gap", "5px");
});

test("the compact composer keeps the send arrow unfilled and grows only as the draft wraps", async ({ page, hosts }) => {
  await catalog(page, options);
  const composer = page.locator(".agent-composer");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const send = button(page, "Send");
  const height = async () => (await composer.boundingBox())!.height;
  const resting = await height();
  expect(resting).toBeLessThanOrEqual(110);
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
  await expect(button(page, "Host: laptop")).toBeVisible();
  await expect(page.locator(".chat-title")).toContainText("laptop");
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
  expect((await meter.boundingBox())!.height).toBeGreaterThanOrEqual(38);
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

test("one tap applies a picker choice without moving focus from the draft", async ({ page, hosts }) => {
  await catalog(page, options);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("still typing");
  await message.evaluate(el => {
    el.addEventListener("blur", () => el.dataset.blurred = "true");
  });
  await button(page, "Model: Sample Pro Medium").tap();
  const menu = page.getByRole("dialog");
  await expect(menu).toBeVisible();
  await expect(menu.locator("[data-active]")).toHaveCount(0);
  await expect(message).toBeFocused();
  await page.getByRole("menuitemradio", { name: "Sample Pro" }).tap();
  await expect(message).toBeFocused();
  await page.getByRole("menuitemradio", { name: "High" }).tap();
  await expect(button(page, "Model: Sample Pro High")).toBeVisible();
  await button(page, "Permissions: Ask first").tap();
  await page.getByRole("menuitemradio", { name: "Review" }).tap();
  await expect(button(page, "Permissions: Review")).toBeVisible();
  await button(page, "Folder: ~").tap();
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await expect(button(page, "Folder: checkout")).toBeVisible();
  await button(page, "Plan mode").tap();
  await expect(button(page, "Plan mode")).toHaveAttribute("aria-pressed", "true");
  await expect(message).toBeFocused();
  await expect(message).not.toHaveAttribute("data-blurred");
  await expect(message).toHaveValue("still typing");
});

test("tapping a setting never summons a closed keyboard, including overflow and search", async ({ page, hosts }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await catalog(page, withUltracode);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.blur();
  await message.evaluate(el => el.addEventListener("focus", () => el.dataset.refocused = "true"));
  const more = button(page, "More model settings");
  await more.tap();
  await page.getByRole("menuitem", { name: "Ultracode: Off" }).tap();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(message).not.toBeFocused();
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Ultracode: On" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Plan mode: Off" }).tap();
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Plan mode: On" })).toBeVisible();
  await more.tap();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, "Folder: ~").tap();
  const search = page.getByRole("textbox", { name: "Search choose folder" });
  await search.tap();
  await expect(search).toBeFocused();
  await search.fill("checkout");
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await expect(button(page, "Folder: checkout")).toBeVisible();
  await expect(message).not.toHaveAttribute("data-refocused");
});

test("host switches keep the keyboard state of the original draft", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "New chat").tap();
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(button(page, "Model: Laptop One")).toBeVisible();
  await message.fill("work here");
  await message.blur();
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await expect(button(page, "Model: Studio One")).toBeVisible();
  await expect(message).not.toBeFocused();
  await message.tap();
  await button(page, "Host: studio").tap();
  await page.getByRole("menuitemradio", { name: "laptop" }).tap();
  await expect(button(page, "Model: Laptop One")).toBeVisible();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("work here");
});

test("search can borrow the keyboard and return it to the draft", async ({ page, hosts }) => {
  await catalog(page, options);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("draft");
  await button(page, "Permissions: Ask first").tap();
  const search = page.getByRole("textbox", { name: "Search permissions" });
  await search.tap();
  await search.fill("review");
  await page.getByRole("menuitemradio", { name: "Review" }).tap();
  await expect(button(page, "Permissions: Review")).toBeVisible();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("draft");
  await button(page, "Folder: ~").tap();
  await page.getByRole("textbox", { name: "Search choose folder" }).fill("checkout");
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await expect(page.getByRole("menuitem", { name: "Select folder" })).toBeVisible();
  await expect(message).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(message).toBeFocused();
});

test("touch picker dismissal keeps draft focus and never selects a highlighted row", async ({ page, hosts }) => {
  await catalog(page, options);
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await message.fill("keep this");
  const model = button(page, "Model: Sample Pro Medium");
  await model.tap();
  await button(page, "Permissions: Ask first").tap();
  await expect(page.getByRole("dialog", { name: "Permissions" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(message).toBeFocused();
  await model.tap();
  await page.getByRole("menuitemradio", { name: "Sample Pro" }).tap();
  await button(page, "Back to models").tap();
  await expect(page.getByRole("dialog", { name: "Model", exact: true })).toBeVisible();
  // The model popup covers the center of the editor.
  await message.tap({ position: { x: (await message.boundingBox())!.width - 12, y: 14 } });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(model).toBeVisible();
  await expect(message).toHaveValue("keep this");
});

test("pickers start at the trigger's left edge and shift only enough to fit", async ({ page, hosts }) => {
  await catalog(page, options);
  for (const width of [390, 320, 430]) {
    await page.setViewportSize({ width, height: 844 });
    for (const name of ["Model: Sample Pro Medium", "Folder: ~", "Permissions: Ask first", "Speed: Standard"]) {
      const trigger = button(page, name);
      await trigger.tap();
      const popup = page.getByRole("dialog");
      await expect(popup).toBeVisible();
      const anchor = (await trigger.boundingBox())!;
      await expect.poll(async () => {
        const rect = (await popup.boundingBox())!;
        return Math.abs(rect.x - Math.min(anchor.x, width - rect.width - 4));
      }, { message: name, timeout: 1800 }).toBeLessThan(1);
      await expect(popup).toBeInViewport({ ratio: 1 });
      await trigger.tap();
      await expect(popup).toHaveCount(0);
    }
  }
});

test("four settings fit an iPhone 13 and overflow stays reachable on narrower phones", async ({ page, hosts }) => {
  await catalog(page, withUltracode);
  const toggle = button(page, "Ultracode");
  const more = button(page, "More model settings");
  await expect(toggle).toBeVisible();
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  for (const width of [390, 320, 375, 430]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 320) {
      await expect(more).toBeVisible();
      await expect(toggle).toHaveCount(0);
      await more.tap();
      await page.getByRole("menuitem", { name: "Ultracode: On" }).tap();
    } else {
      await expect(more).toHaveCount(0);
      await expect(toggle).toHaveAttribute("aria-pressed", String(width === 390));
      await expect(button(page, "Plan mode")).toBeVisible();
    }
    await twoRows(page);
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
      await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/four-" + width + ".png" });
    }
  }
});

test("both composer rows share the message inset and evenly spaced icon columns", async ({ page, hosts }) => {
  await catalog(page, withUltracode);
  await expect(button(page, "Folder: ~")).toHaveCSS("column-gap", "4px");
  const [actions, settings] = await page.locator(".agent-composer-actions, .agent-context").evaluateAll(rows =>
    rows.map(row => Array.from(row.querySelectorAll("svg, .provider-icon"), icon => icon.getBoundingClientRect().left)));
  const text = await page.locator(".agent-composer textarea").evaluate(el =>
    el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft));
  expect(actions!.slice(0, 3)).toEqual([text, text + 38, text + 76]);
  expect(settings![0]).toBe(text);
  expect(settings!.slice(-2)).toEqual(actions!.slice(-2));
  for (const [index, x] of settings!.entries()) {
    if (index > 1) expect(x - settings![index - 1]!).toBe(38);
  }
});
