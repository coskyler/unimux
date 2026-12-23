import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectThemeRepaint } from "./theme";

const panels = ".dv-groupview";
const titles = ".pane-tab-title";
const groupHandle = ".dv-void-container";

function tab(page: Page, title: string) {
  return page.locator(".dv-tab").filter({ has: page.getByText(title, { exact: true }).and(page.locator(titles)) });
}

function pane(page: Page, title: string) {
  return page.locator(panels).filter({ has: tab(page, title) });
}

function view(page: Page, title: string) {
  return page.locator(`[data-content=${JSON.stringify(title)}]`);
}

function tokenColor(page: Page, token: string) {
  return page.evaluate((name) => {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if (!CSS.supports("color", value)) throw new Error(`Invalid color token ${name}`);
    const probe = document.createElement("span");
    probe.style.color = value;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
}

async function paintedPixel(page: Page, x: number, y: number) {
  // Keep physical pixels separate on high-density displays.
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 }, scale: "device" });
  return page.evaluate(async (bytes) => {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
    const context = document.createElement("canvas").getContext("2d");
    if (!context) throw new Error("Missing canvas context");
    context.drawImage(image, 0, 0);
    image.close();
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return `rgb(${red}, ${green}, ${blue})`;
  }, Array.from(png));
}

async function dragTo(source: Locator, target: Locator, x: number, y: number) {
  const bounds = await target.boundingBox();
  if (!bounds) throw new Error("Drop target is not visible");
  await source.dragTo(target, { targetPosition: { x: bounds.width * x, y: bounds.height * y } });
}

async function useNativeWindow(page: Page, platform: string) {
  await page.addInitScript((platform) => {
    Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
    Object.defineProperty(window, "__TAURI__", {
      value: {
        window: {
          getCurrentWindow: () => ({
            async setTitle(title: string) { document.documentElement.dataset.nativeTitle = title; },
          }),
        },
      },
    });
  }, platform);
  await page.reload();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/test/fixtures/layout.html");
  await expect(page.locator(panels)).toHaveCount(3);
});

test("the workspace and tab menu repaint when every color token changes", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.mouse.move(0, 0);
  await expectThemeRepaint(page);
  await tab(page, "Scratchpad").click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await expectThemeRepaint(page);
});

test("dragging workspaces previews the new order, cancels on Escape and persists on drop", async ({ page }) => {
  const list = page.getByRole("navigation", { name: "Workspaces" });
  const rows = list.getByRole("button");
  const first = list.getByRole("button", { name: "unimux", exact: true });
  const last = list.getByRole("button", { name: "Scratch", exact: true });
  const from = await last.boundingBox();
  const to = await first.boundingBox();
  if (!from || !to) throw new Error("Missing workspace rows");
  await last.hover();
  await page.mouse.down();
  try {
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
    await expect.poll(async () => (await first.boundingBox())!.y).toBeGreaterThan(to.y + to.height / 2);
    await expect.poll(async () => (await last.boundingBox())!.y).toBe(to.y);
    await page.keyboard.press("Escape");
  } finally {
    await page.mouse.up();
  }
  await expect(rows).toHaveText(["unimux", "Experiments", "Scratch"]);
  await expect.poll(async () => (await last.boundingBox())!.y).toBe(from.y);
  await last.dragTo(first, { steps: 12 });
  await expect(rows).toHaveText(["Scratch", "unimux", "Experiments"]);
  await expect(first).toHaveAttribute("aria-current", "page");
  await page.reload();
  await expect(rows).toHaveText(["Scratch", "unimux", "Experiments"]);
  await expect(first).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("ControlOrMeta+1");
  await expect(last).toHaveAttribute("aria-current", "page");
});

test("releasing a cancelled workspace drag after the rows settle does not select the workspace", async ({ page }) => {
  await page.clock.install();
  const list = page.getByRole("navigation", { name: "Workspaces" });
  const first = list.getByRole("button", { name: "unimux", exact: true });
  const last = list.getByRole("button", { name: "Scratch", exact: true });
  const box = (await last.boundingBox())!;
  await last.hover();
  await page.mouse.down();
  try {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 9, { steps: 3 });
    await expect(list.locator("[data-dragging]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(list.locator("[data-dragging]")).toHaveCount(0);
    await page.clock.runFor(300);
    await last.hover();
  } finally {
    await page.mouse.up();
  }
  await expect(first).toHaveAttribute("aria-current", "page");
  await last.press("Enter");
  await expect(last).toHaveAttribute("aria-current", "page");
  await first.click();
  await expect(first).toHaveAttribute("aria-current", "page");
});

async function loadLongWorkspaceList(page: Page) {
  await page.setViewportSize({ width: 650, height: 440 });
  await page.evaluate(() => {
    const key = "unimux.workspaces.v3";
    const state = JSON.parse(localStorage.getItem(key)!);
    state.shell.workspaces.push(...Array.from({ length: 35 }, (_, index) => ({
      id: `scroll-workspace-${index}`, name: `Workspace ${index}`,
    })));
    localStorage.setItem(key, JSON.stringify(state));
  });
  await page.reload();
  const list = page.getByRole("navigation", { name: "Workspaces" });
  await expect(list.getByRole("button", { name: "Workspace 34", exact: true })).toBeAttached();
  return list;
}

test("dragging to the bottom edge scrolls the list and allows dropping after the last workspace", async ({ page }) => {
  const list = await loadLongWorkspaceList(page);
  const bounds = await list.boundingBox();
  if (!bounds) throw new Error("Missing workspace list");
  await list.getByRole("button", { name: "Experiments" }).hover();
  await page.mouse.down();
  try {
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height - 5, { steps: 12 });
    await expect(list.getByRole("button", { name: "Workspace 34" })).toBeInViewport({ ratio: 1 });
    await expect.poll(() => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(1);
  } finally {
    await page.mouse.up();
  }
  await expect(list.getByRole("button").last()).toHaveText("Experiments");
  await expect(list.getByRole("button").first()).toHaveAttribute("aria-current", "page");
});

test("workspace navigation scrolls independently of the fixed dashboard", async ({ page }) => {
  const list = await loadLongWorkspaceList(page);
  const sidebar = page.getByRole("complementary", { name: "Workspace sidebar" });
  await expect(sidebar).toHaveCSS("overflow", "clip");
  await expect(list).toHaveCSS("overflow-y", "auto");
  await expect(list).toHaveCSS("overscroll-behavior", "none");
  await list.hover();
  await page.mouse.wheel(0, 400);
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.mouse.wheel(500, 800);
  await expect.poll(() => page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0, 0]);
  await expect(page.locator(".app-chrome")).toBeInViewport();
  await expect(page.getByRole("button", { name: "New workspace", exact: true })).toBeInViewport();
});

test("the compact window fills the area below its title strip and the sidebar can disappear", async ({ page }) => {
  const titleStrip = page.locator(".app-chrome");
  await expect(titleStrip).toHaveCSS("height", "24px");
  await expect(titleStrip.getByRole("button")).toHaveCount(3);
  await expect(titleStrip.locator("button").last()).toHaveAccessibleName("Settings");
  await expect(titleStrip.locator(".sidebar-toggle + button")).toHaveAttribute("aria-label", "New workspace");
  await expect(page.getByRole("navigation", {name:"Workspaces"}).getByRole("button", {name:"New workspace",exact:true})).toHaveCount(0);
  await expect(titleStrip.getByRole("heading")).toHaveText("unimux");
  await expect(page.getByRole("toolbar", { name: "Layout controls" })).toHaveCount(0);
  await expect(page.locator("footer")).toHaveCount(0);

  const board = page.getByRole("main", { name: "Workspace layout" });
  await expect(board).toHaveCSS("margin", "0px");
  const sidebar = page.getByRole("complementary", { name: "Workspace sidebar", includeHidden: true });
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(sidebar).toBeHidden();
  await expect.poll(() => board.boundingBox()).toEqual({ x: 0, y: 24, width: 1280, height: 776 });
  await expect(page.locator(panels)).toHaveCount(3);

  await page.reload();
  await expect(page.getByRole("button", { name: "Show sidebar" })).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await expect(sidebar).toBeVisible();
  await expect.poll(async () => (await board.boundingBox())?.x).toBeGreaterThan(0);
  await expect(titleStrip.getByRole("heading")).toHaveText("unimux");
});

test("dragging the workspace sidebar resizes the board and remembers its width", async ({page}) => {
  const sidebar = page.getByRole("complementary", {name:"Workspace sidebar"});
  const divider = page.getByRole("separator", {name:"Resize workspace sidebar"});
  const board = page.getByRole("main", {name:"Workspace layout"});
  const width = () => sidebar.evaluate(node => Math.round(node.getBoundingClientRect().width));
  const initial = await width();
  const bounds = (await divider.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width/2, bounds.y + bounds.height/2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width/2 + 110, bounds.y + bounds.height/2, {steps:8});
  await page.mouse.up();
  const desired = initial + 110;
  await expect.poll(width).toBeCloseTo(desired, 0);
  await expect.poll(() => board.evaluate(node=>Math.round(node.getBoundingClientRect().left))).toBeCloseTo(desired, 0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("unimux.workspaces.v3")!).shell.sidebarWidth)).toBe(desired);
  await page.getByRole("button", {name:"Hide sidebar"}).click();
  await expect(divider).toHaveCount(0);
  await page.getByRole("button", {name:"Show sidebar"}).click();
  await expect.poll(width).toBe(desired);
  await page.getByRole("button", {name:"Experiments",exact:true}).click();
  await expect.poll(width).toBe(desired);
  await page.reload();
  await expect.poll(width).toBe(desired);
  const viewport = page.viewportSize()!;
  await page.setViewportSize({width:480,height:viewport.height});
  await expect.poll(width).toBeLessThanOrEqual(240);
  await page.setViewportSize(viewport);
  await expect.poll(width).toBe(desired);
});

test("workspace shortcuts toggle the sidebar and close only the active tab", async ({ page }) => {
  const mod = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta" : "Control");
  const sidebar = page.locator(".sidebar-toggle");
  await tab(page, "Notes").click();
  await expect(tab(page, "Notes")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press(mod + "+b");
  await expect(sidebar).toHaveAttribute("aria-expanded", "false");

  await page.evaluate(() => {
    const modal = document.createElement("dialog");
    document.body.append(modal);
    modal.showModal();
  });
  await page.keyboard.press(mod + "+w");
  await expect(tab(page, "Notes")).toBeVisible();
  await page.evaluate(() => document.querySelector("dialog")!.remove());
  await page.keyboard.press(mod + "+w");
  await expect(tab(page, "Notes")).toHaveCount(0);
  await expect(view(page, "Layout")).toBeVisible();
  await expect(view(page, "Scratchpad")).toBeVisible();

  await page.keyboard.press(mod + "+b");
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await page.keyboard.press(mod + "+w");
  await expect(page.getByRole("button", { name: "Experiments", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Scratch", exact: true })).toBeVisible();
});

test("closing a pane returns to the last visited pane across workspace switches", async ({ page }) => {
  for (const title of ["Layout", "Scratchpad", "Preview", "Scratchpad"]) {
    await tab(page, title).click();
    await expect(pane(page, title)).toHaveClass(/dv-active-group/);
  }
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await page.getByRole("button", { name: "unimux", exact: true }).click();
  await expect(pane(page, "Scratchpad")).toHaveClass(/dv-active-group/);
  await page.keyboard.press("ControlOrMeta+w");
  await expect(tab(page, "Preview")).toBeFocused();
  await expect(pane(page, "Preview")).toHaveClass(/dv-active-group/);
  await tab(page, "Preview").press("Backspace");
  await expect(tab(page, "Layout")).toBeFocused();
});

test("closing tabs in a background pane preserves the focused pane", async ({ page }) => {
  await tab(page, "Scratchpad").click();
  await expect(pane(page, "Scratchpad")).toHaveClass(/dv-active-group/);
  await page.getByRole("button", { name: "Close Layout" }).click();
  await expect(view(page, "Notes")).toBeVisible();
  await expect(pane(page, "Scratchpad")).toHaveClass(/dv-active-group/);
  await page.getByRole("button", { name: "Close Notes" }).click();
  await expect(tab(page, "Notes")).toHaveCount(0);
  await expect(pane(page, "Scratchpad")).toHaveClass(/dv-active-group/);
});

test("reload preserves both pane and tab focus order", async ({ page }) => {
  await page.getByRole("button", { name: "New tab in Layout pane" }).click();
  for (const title of ["Tab 1", "Layout", "Notes", "Preview", "Scratchpad"]) {
    await tab(page, title).click();
    await expect(pane(page, title)).toHaveClass(/dv-active-group/);
    await expect(tab(page, title)).toHaveAttribute("aria-selected", "true");
  }
  await page.reload();
  for (const [closing, next] of [["Scratchpad", "Preview"], ["Preview", "Notes"], ["Notes", "Layout"], ["Layout", "Tab 1"]] as const) {
    await expect(pane(page, closing)).toHaveClass(/dv-active-group/);
    await page.getByRole("button", { name: `Close ${closing}`, exact: true }).click();
    await expect(tab(page, next)).toBeFocused();
  }
});

test("new workspace uses the shared shortcut even when the sidebar is hidden", async ({page}) => {
  const mod = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta" : "Control");
  await page.getByRole("button", {name:"Hide sidebar"}).click();
  await page.keyboard.press(mod + "+Shift+n");
  await expect(page.locator(".app-chrome h1")).toHaveText("unimux");
  await page.keyboard.press(mod + "+n");
  await expect(page.getByRole("textbox", {name:"Workspace name"})).toBeFocused();
  await expect(page.getByRole("textbox", {name:"Workspace name"})).toHaveValue("Workspace 1");
  await expect(page.getByRole("button", {name:"Hide sidebar"})).toBeVisible();
  await page.getByRole("textbox", {name:"Workspace name"}).press("Enter");
  await expect(page.locator(".app-chrome h1")).toHaveText("Workspace 1");
});

for (const chrome of [
  { os: "windows", platform: "Win32", inset: "padding-right", reserved: "144px" },
  { os: "macos", platform: "MacIntel", inset: "padding-left", reserved: "78px" },
]) {
  test(`the ${chrome.os} title bar reserves native controls and shows the selected workspace`, async ({ page }) => {
    await useNativeWindow(page, chrome.platform);
    const app = page.locator(".app");
    const bar = page.locator(".app-chrome");
    await expect(app).toHaveAttribute("data-native-chrome", chrome.os);
    await expect(bar).toHaveCSS("height", "32px");
    await expect(bar).toHaveCSS(chrome.inset, chrome.reserved);
    await expect(bar.locator("> :first-child")).toHaveText("unimux");
    await expect(bar.getByRole("button", { name: "Hide sidebar" })).toHaveCount(1);

    await page.getByRole("button", { name: "Experiments", exact: true }).click();
    await expect(bar.getByRole("heading")).toHaveText("Experiments");
    await expect(page.locator("html")).toHaveAttribute("data-native-title", "Experiments");
    await expect(page).toHaveTitle("Experiments");
    await bar.getByRole("button", { name: "Hide sidebar" }).click();
    await expect(page.getByRole("complementary", { name: "Workspace sidebar" })).toBeHidden();
  });

  test(`the ${chrome.os} app suppresses browser menus and reload shortcuts`, async ({ page }) => {
    const board = page.getByRole("main", { name: "Workspace layout" });
    const canceledEvents = () => board.evaluate((element, isMac) => {
      const modifier = isMac ? { metaKey: true } : { ctrlKey: true };
      const keydown = (options: KeyboardEventInit) => new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, ...options,
      });
      return [
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        keydown({ ...modifier, key: "r" }),
        keydown({ ...modifier, key: "R", shiftKey: true }),
        keydown({ key: "F5" }),
        keydown({ ...modifier, key: "c" }),
      ].map((event) => !element.dispatchEvent(event));
    }, chrome.os === "macos");

    expect(await canceledEvents()).toEqual([false, false, false, false, false]);
    await useNativeWindow(page, chrome.platform);
    await expect(page.locator(".app")).toHaveAttribute("data-native-chrome", chrome.os);
    expect(await canceledEvents()).toEqual([true, true, true, true, false]);

    await tab(page, "Layout").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Split right" })).toBeVisible();
  });
}

test("the active tab marker follows pane focus on the shared canvas", async ({ page }) => {
  const accent = await tokenColor(page, "--accent");
  const neutral = await tokenColor(page, "--text-muted");
  const canvas = await tokenColor(page, "--canvas");
  const layout = tab(page, "Layout");
  const scratchpad = tab(page, "Scratchpad");
  const marker = (tab: Locator) => tab.evaluate((element) => getComputedStyle(element).boxShadow);

  await expect.poll(() => marker(layout)).toContain(accent);
  await expect.poll(() => marker(scratchpad)).toContain(neutral);
  await expect(scratchpad).toHaveCSS("background-color", canvas);

  await scratchpad.click();
  await expect.poll(() => marker(scratchpad)).toContain(accent);
  await expect.poll(() => marker(layout)).toContain(neutral);
  await expect(layout).toHaveCSS("background-color", canvas);
});

test("a control can cancel a drag press while its pane takes keyboard focus", async ({ page }) => {
  const previous = pane(page, "Layout");
  await previous.locator('[role="tabpanel"]').focus();
  const target = view(page, "Scratchpad");
  await target.evaluate(el => el.addEventListener("pointerdown", event => event.preventDefault(), { once: true }));
  await target.hover();
  await page.mouse.down();
  await expect(pane(page, "Scratchpad")).toHaveClass(/dv-active-group/);
  await expect(pane(page, "Scratchpad").locator(".window-host")).toBeFocused();
  await page.mouse.up();
});

test("keyboard focus leaves the selected tab's blue top edge visible", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await page.getByRole("button", { name: "Open draft", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+Alt+BracketRight");
  await page.getByRole("button", { name: "Request attention for first draft" }).click();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ControlOrMeta+Alt+BracketRight");
  await expect(tab(page, "Draft 1")).toHaveAccessibleDescription("1 unread notice");
  const selected = page.locator(".dv-active-group").getByRole("tab", { selected: true });
  await expect(selected).toBeFocused();
  expect(await selected.evaluate(el => el.matches(":focus-visible"))).toBe(true);
  const bounds = await selected.boundingBox();
  if (!bounds) throw new Error("Missing selected tab");
  const x = Math.floor(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y);
  expect(await paintedPixel(page, x, y)).toBe(await tokenColor(page, "--accent"));
  expect(await paintedPixel(page, x, y + 2)).toBe(await tokenColor(page, "--border"));
});

test("split dividers leave the lower pane's tab marker visible", async ({ page }) => {
  const preview = tab(page, "Preview");
  const bounds = await preview.boundingBox();
  const upper = await pane(page, "Scratchpad").boundingBox();
  const left = await pane(page, "Layout").boundingBox();
  if (!bounds || !upper || !left) throw new Error("Missing stacked panes");

  const x = Math.floor(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y);
  expect(await paintedPixel(page, x, y)).toBe(await tokenColor(page, "--text-muted"));
  expect(bounds.y - (upper.y + upper.height)).toBe(1);
  expect(bounds.x - (left.x + left.width)).toBe(1);

  await preview.click();
  const accent = await tokenColor(page, "--accent");
  expect(await paintedPixel(page, x, y)).toBe(accent);

  await page.mouse.move(x, y - 1);
  const resizeColor = await tokenColor(page, "--border-strong");
  await expect.poll(() => paintedPixel(page, x, y - 1)).toBe(resizeColor);
  expect(await paintedPixel(page, x, y - 2)).toBe(await tokenColor(page, "--canvas"));
  expect(await paintedPixel(page, x, y)).toBe(accent);
});

test("the tab bar underline breaks only under the selected tab", async ({ page }) => {
  const layout = tab(page, "Layout");
  const notes = tab(page, "Notes");
  const strip = pane(page, "Layout").locator(".dv-tabs-and-actions-container");
  const border = await tokenColor(page, "--border");
  const canvas = await tokenColor(page, "--canvas");

  async function underline(locator: Locator) {
    const bounds = await locator.boundingBox();
    if (!bounds) throw new Error("Missing tab bar segment");
    return paintedPixel(page, Math.floor(bounds.x + bounds.width / 2), Math.floor(bounds.y + bounds.height - 1));
  }

  expect(await underline(layout)).toBe(canvas);
  expect(await underline(notes)).toBe(border);
  expect(await underline(strip)).toBe(border);

  await notes.click();
  expect(await underline(layout)).toBe(border);
  expect(await underline(notes)).toBe(canvas);
});

test("tabs switch independently and a workspace restores its layout", async ({ page }) => {
  await expect(view(page, "Layout")).toBeVisible();
  await tab(page, "Notes").click();
  await expect(view(page, "Notes")).toBeVisible();
  await expect(view(page, "Layout")).toBeHidden();
  await expect(view(page, "Scratchpad")).toBeVisible();
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await expect(page.locator(panels)).toHaveCount(1);
  await tab(page, "Tab 1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split down", exact: true }).click();
  await expect(page.locator(panels)).toHaveCount(2);
  await page.getByRole("button", { name: "unimux", exact: true }).click();
  await expect(page.locator(panels)).toHaveCount(3);
  await expect(view(page, "Notes")).toBeVisible();
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await expect(page.locator(panels)).toHaveCount(2);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Experiments", exact: true })).toBeVisible();
  await expect(page.locator(panels)).toHaveCount(2);
});

test("both tab menus share the workspace theme and overflow close buttons align", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 650 });
  const menuColor = await tokenColor(page, "--surface");
  const radius = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.borderRadius = "var(--radius-surface)";
    document.body.append(probe);
    const value = getComputedStyle(probe).borderRadius;
    probe.remove();
    return value;
  });
  await tab(page, "Scratchpad").click({ button: "right" });
  const context = page.getByRole("menu");
  await expect(context).toHaveCSS("background-color", menuColor);
  await expect(context).toHaveCSS("border-radius", radius);
  await expect(context.getByRole("menuitem", { name: "Split right" })).toHaveCSS("height", "22px");
  await page.keyboard.press("Escape");
  await expect(context).toBeHidden();

  const group = pane(page, "Scratchpad");
  const addTab = group.getByRole("button", { name: /^New tab in / });
  for (let index = 0; index < 8; index++) await addTab.click();

  await group.locator(".dv-tabs-overflow-dropdown-default").click();
  const overflow = page.locator(".dv-tabs-overflow-container");
  await expect(overflow).toHaveCSS("background-color", menuColor);
  await expect(overflow).toHaveCSS("border-radius", radius);
  await expect(overflow.locator(".popup-row").first()).toHaveCSS("height", "22px");
  await expect.poll(async () => {
    const bounds = await overflow.boundingBox();
    return bounds && bounds.x + bounds.width;
  }).toBeLessThanOrEqual(650);
  const closeButtons = overflow.getByRole("button", { name: /^Close / });
  await expect(closeButtons.nth(1)).toBeVisible();

  const gaps = await closeButtons.evaluateAll((buttons) => buttons.map((button) => {
    const row = button.closest(".dv-tab");
    if (!row) throw new Error("Missing overflow row");
    return row.getBoundingClientRect().right - button.getBoundingClientRect().right;
  }));
  for (const gap of gaps) {
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(5);
  }

  const row = overflow.locator(".dv-tab").filter({ hasNotText: "Scratchpad" }).first();
  const title = await row.locator(".popup-row-label").innerText();
  await expect(group.getByText(title, { exact: true })).toHaveCount(1);
  await row.getByRole("button", { name: `Close ${title}` }).click();
  await expect(group.getByText(title, { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await group.locator(".dv-tabs-overflow-dropdown-default").click();
  const next = overflow.locator(".popup-row-label").first();
  const nextTitle = await next.innerText();
  await next.click();
  await expect(overflow).toBeHidden();
  await expect(view(page, nextTitle)).toBeVisible();
});

test("tab menu actions share type-to-search and keyboard dismissal", async ({page}) => {
  const target = tab(page, "Scratchpad");
  await target.press("Shift+F10");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.type("down");
  await expect(page.getByRole("menuitem")).toHaveCount(1);
  await expect(page.getByRole("textbox", {name:"Search actions"})).toHaveValue("down");
  await page.keyboard.press("Escape");
  await expect(target).toBeFocused();
  await target.press("Shift+F10");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.type("splr");
  await expect(page.getByRole("menuitem")).toHaveText(["Split right"]);
  await page.keyboard.press("Enter");
  await expect(page.locator(panels)).toHaveCount(4);
});

test("the tab context menu supports keyboard selection and returns focus on Escape", async ({ page }) => {
  const target = tab(page, "Scratchpad");
  await target.focus();
  await page.keyboard.press("Shift+F10");

  const menu = page.getByRole("menu");
  const splitRight = menu.getByRole("menuitem", { name: "Split right" });
  const splitDown = menu.getByRole("menuitem", { name: "Split down" });
  await expect(splitRight).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(splitDown).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(target).toBeFocused();

  await page.keyboard.press("Shift+F10");
  await expect(splitRight).toBeFocused();
  await page.keyboard.press("End");
  await expect(splitDown).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
  await expect(page.locator(panels)).toHaveCount(4);
  const sourcePane = await pane(page, "Scratchpad").boundingBox();
  const newPane = await pane(page, "Tab 1").boundingBox();
  if (!sourcePane || !newPane) throw new Error("Missing split pane");
  expect(newPane.x).toBe(sourcePane.x);
  expect(newPane.y).toBeGreaterThan(sourcePane.y);
});

test("a tab reorders, splits into its own pane, and stacks again", async ({ page }) => {
  await dragTo(tab(page, "Notes"), tab(page, "Layout"), .15, .5);
  await expect(pane(page, "Layout").locator(titles)).toHaveText(["Notes", "Layout"]);

  await dragTo(tab(page, "Notes"), pane(page, "Scratchpad").locator(".dv-content-container"), .95, .5);
  await expect(page.locator(panels)).toHaveCount(4);
  await expect(pane(page, "Notes").locator(titles)).toHaveText(["Notes"]);
  await expect(pane(page, "Notes")).toHaveClass(/dv-active-group/);
  const moved = await pane(page, "Notes").boundingBox();
  const neighbor = await pane(page, "Scratchpad").boundingBox();
  expect(moved!.x).toBeGreaterThan(neighbor!.x);

  await dragTo(tab(page, "Notes"), pane(page, "Layout").locator(groupHandle), .7, .5);
  await expect(page.locator(panels)).toHaveCount(3);
  await expect(pane(page, "Layout").locator(titles)).toHaveText(["Layout", "Notes"]);
  await expect(view(page, "Notes")).toBeVisible();
});

test("a tab drag marks the insertion gap with one accent line", async ({ page }) => {
  await page.getByRole("button", { name: "New tab in Layout pane" }).click();
  const from = await tab(page, "Layout").boundingBox();
  const middle = await tab(page, "Notes").boundingBox();
  const last = await tab(page, "Tab 1").boundingBox();
  if (!from || !middle || !last) throw new Error("Missing tab");
  const { height } = from;
  const y = from.y + height / 2;
  const accent = await tokenColor(page, "--accent");
  const line = page.locator(".dv-drop-target-selection:visible");
  async function checkLine(x: number, expectedX: number) {
    await page.mouse.move(x - 3, y, { steps: 12 });
    await page.mouse.move(x, y, { steps: 5 });
    await expect(line).toHaveCSS("background-color", accent);
    await expect(line).toHaveCSS("width", "2px");
    await expect(line).toHaveCSS("height", `${height}px`);
    const box = await line.boundingBox();
    expect(Math.abs(box!.x - expectedX)).toBeLessThan(1);
  }

  const start = from.x + from.width / 3;
  await page.mouse.move(start, y);
  await page.mouse.down();
  try {
    await page.mouse.move(start + 12, y, { steps: 3 });
    const end = last.x + last.width;
    await checkLine(last.x + last.width * .65, end - 2);
    await checkLine(end + 10, end - 2);
    await checkLine(middle.x + middle.width * .65, last.x - 1);
    await checkLine(last.x + last.width * .25, last.x - 1);
  } finally {
    await page.mouse.up();
  }
  await expect(pane(page, "Layout").locator(titles)).toHaveText(["Notes", "Layout", "Tab 1"]);
});

test("the split preview outlines and fills the half of the pane that will receive the tab", async ({ page }) => {
  const from = await tab(page, "Notes").boundingBox();
  const target = await pane(page, "Scratchpad").locator(".dv-content-container").boundingBox();
  if (!from || !target) throw new Error("Missing drag source or target");
  const start = { x: from.x + from.width / 3, y: from.y + from.height / 2 };
  const end = { x: target.x + target.width * .94, y: target.y + target.height / 2 };

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  try {
    await page.mouse.move(start.x + 12, start.y, { steps: 3 });
    await page.mouse.move(end.x - 3, end.y, { steps: 8 });
    await page.mouse.move(end.x, end.y);
    const preview = page.locator(".dv-drop-target-selection:visible, .dv-drop-target-anchor:visible").last();
    await expect(preview).toHaveCSS("border-top-color", await tokenColor(page, "--accent"));
    await expect(preview).toHaveCSS("border-top-width", "2px");
    await expect(preview).toHaveCSS("border-radius", await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--radius-window-overlay").trim()));
    await expect(preview).toHaveCSS("background-color", await tokenColor(page, "--drop-fill"));
    await expect.poll(async () => Math.round((await preview.boundingBox())?.width ?? 0))
      .toBe(Math.round(target.width / 2));
  } finally {
    await page.mouse.up();
  }
  // Let the webview finish the drop before Playwright closes its context.
  await expect(page.locator(panels)).toHaveCount(4);
  await expect(pane(page, "Notes").locator(titles)).toHaveText(["Notes"]);
});

test("a whole pane moves and merges while keeping its tab order", async ({ page }) => {
  await dragTo(pane(page, "Layout").locator(groupHandle), pane(page, "Scratchpad").locator(".dv-content-container"), .55, .9);
  await expect(page.locator(panels)).toHaveCount(3);
  await expect(pane(page, "Layout").locator(titles)).toHaveText(["Layout", "Notes"]);
  const moved = await pane(page, "Layout").boundingBox();
  const neighbor = await pane(page, "Scratchpad").boundingBox();
  expect(moved!.y).toBeGreaterThan(neighbor!.y);

  await dragTo(pane(page, "Layout").locator(groupHandle), pane(page, "Preview").locator(".dv-content-container"), .5, .5);
  await expect(page.locator(panels)).toHaveCount(2);
  await expect(pane(page, "Preview").locator(titles)).toHaveText(["Preview", "Layout", "Notes"]);
  await expect(pane(page, "Preview")).toHaveClass(/dv-active-group/);
  await expect(view(page, "Layout")).toBeVisible();
});

test("dropping outside the active workspace leaves the layout in place", async ({ page }) => {
  await dragTo(tab(page, "Notes"), page.getByRole("complementary", { name: "Workspace sidebar" }), .5, .6);
  await expect(page.locator(panels)).toHaveCount(3);
  await expect(pane(page, "Layout").locator(titles)).toHaveText(["Layout", "Notes"]);
});

test("resizing and keyboard focus follow the split layout", async ({ page }) => {
  const sash = page.locator(".dv-horizontal > .dv-sash-container > .dv-sash.dv-enabled").first();
  const divider = await sash.boundingBox();
  const before = await pane(page, "Layout").boundingBox();
  if (!divider || !before) throw new Error("Missing seeded layout");
  const handle = { x: divider.x + divider.width / 2, y: divider.y + divider.height / 4 };
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x + 100, handle.y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await pane(page, "Layout").boundingBox())?.width).toBeGreaterThan(before.width + 60);

  await tab(page, "Layout").click();
  await page.keyboard.press("ControlOrMeta+Alt+BracketRight");
  await expect(view(page, "Notes")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Alt+ArrowRight");
  await expect(pane(page, "Notes")).not.toHaveClass(/dv-active-group/);
  await page.keyboard.press("ControlOrMeta+Alt+ArrowLeft");
  await expect(pane(page, "Notes")).toHaveClass(/dv-active-group/);
  await page.reload();
  await expect(view(page, "Notes")).toBeVisible();
  await expect(pane(page, "Notes")).toHaveClass(/dv-active-group/);
  await expect.poll(async () => (await pane(page, "Notes").boundingBox())?.width).toBeGreaterThan(before.width + 60);
});

test("creates and renames a workspace and deletes it when its last tab closes", async ({ page }) => {
  await page.evaluate(() => Object.defineProperty(Crypto.prototype, "randomUUID", { value: undefined, configurable: true }));
  await page.getByRole("button", { name: "New workspace" }).click();
  const name = page.getByRole("textbox", { name: "Workspace name" });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("Workspace 1");
  expect(await name.evaluate((field: HTMLInputElement) => [field.selectionStart, field.selectionEnd])).toEqual([0, "Workspace 1".length]);
  await name.fill("Design");
  await name.press("Enter");
  await expect(page.getByRole("heading", { name: "Design" })).toBeVisible();
  await page.getByRole("button", { name: "Design", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await name.fill("UI Design");
  await name.press("Enter");
  await expect(page.getByRole("button", { name: "UI Design", exact: true })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Close Tab 1", exact: true }).click();
  await expect(page.getByRole("button", { name: "UI Design", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Scratch", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "UI Design", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Scratch", exact: true })).toBeVisible();
});

test("closing the final workspace with the keyboard leaves an empty catalog", async ({ page }) => {
  for (const title of ["Layout", "Notes", "Scratchpad", "Preview"]) {
    await page.getByRole("button", { name: `Close ${title}`, exact: true }).click();
  }
  await expect(page.getByRole("heading", { name: "Experiments", exact: true })).toBeVisible();
  await tab(page, "Tab 1").press("Delete");
  await expect(page.getByRole("heading", { name: "Scratch", exact: true })).toBeVisible();
  await page.getByRole("tab").press("Backspace");
  const workspaces = page.getByRole("navigation", { name: "Workspaces" }).locator(".workspace-link");
  await expect(workspaces).toHaveCount(0);
  await page.reload();
  await expect(workspaces).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Create a workspace", exact: true })).toBeVisible();
  await page.getByRole("main").getByRole("button", { name: "New workspace", exact: true }).click();
  const name = page.getByRole("textbox", { name: "Workspace name" });
  await name.fill("Fresh workspace");
  await name.press("Enter");
  await expect(workspaces).toHaveText(["Fresh workspace"]);
});

test("inline workspace rename supports cancel, blur, and keyboard menu focus", async ({ page }) => {
  const sidebar = page.getByRole("navigation", { name: "Workspaces" });
  await page.locator(".app-chrome").getByRole("button", { name: "New workspace" }).click();
  await expect(page.getByRole("heading", { name: "Workspace 1", exact: true })).toBeVisible();
  const name = page.getByRole("textbox", { name: "Workspace name" });
  await expect(name).toBeFocused();
  const scratch = sidebar.getByRole("button", { name: "Scratch", exact: true });
  await scratch.click();
  await expect(scratch).toHaveAttribute("aria-current", "page");
  const workspace = sidebar.getByRole("button", { name: "Workspace 1", exact: true });
  await expect(workspace).toBeVisible();
  await expect(name).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await workspace.press("Shift+F10");
  const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
  await expect(rename).toBeFocused();
  await rename.press("Escape");
  await expect(workspace).toBeFocused();
  await workspace.press("Shift+F10");
  await rename.press("Enter");
  await expect(name).toBeFocused();
  await name.fill("Discard this");
  await name.press("Escape");
  await expect(workspace).toBeFocused();
  await workspace.click({ button: "right" });
  await rename.click();
  await name.fill("    ");
  await name.press("Enter");
  await expect(workspace).toBeVisible();
  await workspace.click({ button: "right" });
  await rename.click();
  await name.fill("Persist this");
  await page.getByRole("main").click({ position: { x: 50, y: 40 } });
  await expect(sidebar.getByRole("button", { name: "Persist this", exact: true })).toBeVisible();
  await expect(scratch).toHaveAttribute("aria-current", "page");
});

test("workspace rename highlights the name and keeps the active marker centered", async ({ page }) => {
  const sidebar = page.getByRole("navigation", { name: "Workspaces" });
  const row = sidebar.locator('.workspace-row[data-selected="true"]');
  const markerOffset = () => row.evaluate((element) => {
    const { top, marginTop, height } = getComputedStyle(element, "::before");
    return parseFloat(top) + parseFloat(marginTop) + (parseFloat(height) - element.clientHeight) / 2;
  });
  const scratch = sidebar.getByRole("button", { name: "Scratch", exact: true });
  await scratch.click();
  expect(await markerOffset()).toBeCloseTo(0);

  await scratch.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const name = sidebar.getByRole("textbox", { name: "Workspace name" });
  await expect(name).toBeFocused();
  expect(await markerOffset()).toBeCloseTo(0);
  const selection = await name.evaluate((input) => {
    const { backgroundColor, color } = getComputedStyle(input, "::selection");
    return { backgroundColor, color };
  });
  expect(selection.backgroundColor).toBe(await tokenColor(page, "--text-selection"));
  expect(selection.color).toBe(await tokenColor(page, "--text"));

  await name.fill("");
  const fieldBounds = await name.boundingBox();
  const rowBounds = await row.boundingBox();
  if (!fieldBounds || !rowBounds) throw new Error("Workspace rename field is missing");
  expect(fieldBounds.width).toBeGreaterThanOrEqual(60);
  expect(fieldBounds.width).toBeLessThan(rowBounds.width / 2);
  await name.fill("A workspace name long enough to reach the edge of the list");
  const expandedBounds = await name.boundingBox();
  if (!expandedBounds) throw new Error("Workspace rename field is missing");
  expect(expandedBounds.width).toBeGreaterThan(fieldBounds.width);
  expect(expandedBounds.x + expandedBounds.width).toBeLessThan(rowBounds.x + rowBounds.width);
  expect(await markerOffset()).toBeCloseTo(0);
});
