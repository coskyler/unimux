import { expect, test, type Locator, type Page } from "@playwright/test";

const storageKey = "unimux.workspaces.v3";

test("panes fill the board before the first paint of each sidebar toggle", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create a workspace" })).toBeVisible();
  await expect(page.locator(".workspace-link")).toHaveCount(0);
  await page.getByRole("main").getByRole("button", { name: "New workspace" }).click();
  await page.getByRole("textbox", { name: "Workspace name" }).press("Enter");
  await expect(page.locator(".agent-window")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+d");
  await expect(page.locator(".agent-window:visible")).toHaveCount(2);
  const board = page.getByRole("main", { name: "Workspace layout" });
  const toggle = page.locator(".sidebar-toggle");

  async function toggleAndMeasure() {
    const result = await board.evaluate((element) => {
      const button = document.querySelector<HTMLButtonElement>(".sidebar-toggle");
      if (!button) throw new Error("Missing sidebar toggle");
      const initialWidth = element.getBoundingClientRect().width;
      return new Promise<{ boardRight: number; panes: number[][]; agents: number[][] }>((resolve) => {
        // Sample during resize notification so a layout deferred to the next frame fails.
        const observer = new ResizeObserver(() => {
          const rect = element.getBoundingClientRect();
          if (rect.width === initialWidth) return;
          observer.disconnect();
          const edges = (selector: string) => Array.from(element.querySelectorAll(selector),
            node => node.getBoundingClientRect()).sort((a, b) => a.left - b.left)
            .map(({ left, right }) => [left, right]);
          resolve({ boardRight: rect.right, panes: edges('[role="tabpanel"]'), agents: edges(".agent-window") });
        });
        observer.observe(element);
        button.click();
      });
    });
    expect(result.panes).toHaveLength(2);
    expect(result.panes.at(-1)?.[1]).toBe(result.boardRight);
    expect(result.agents).toEqual(result.panes);
  }

  await toggleAndMeasure();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggleAndMeasure();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
});

test("a restored Source Viewer labels its pinned comparison with the requested refs", async ({ page }) => {
  await page.goto("/");
  const sha = "0123456789abcdef".repeat(2) + "01234567";
  const pinned = { cwd: "/repo", diff: { from: { ref: sha }, to: { ref: sha } } };
  const storedTarget = await page.evaluate(async ({ storageKey, pinned }) => {
    const modulePath = "/src/windows/source/window.tsx";
    const { createSourceWindow } = await import(modulePath);
    const viewer = createSourceWindow({ client: () => ({ request: async () => pinned }) });
    const record = await viewer.create({ title: "Changes", cwd: pinned.cwd,
      diff: { from: { ref: "HEAD" }, to: { ref: "feature/long-branch-name" } } });
    localStorage.setItem(storageKey, JSON.stringify({
      shell: { activeId: "project", sidebarVisible: true, workspaces: [{ id: "project", name: "Project" }] },
      boards: { project: { windows: { changes: record } } },
    }));
    return record.state.target;
  }, { storageKey, pinned });
  expect(storedTarget).toEqual(pinned);
  await page.reload();
  const label = page.locator(".source-target");
  await expect(label).toHaveText("HEAD → feature/long-branch-name");
  expect(await label.getAttribute("title")).toBeNull();
});

function tab(page: Page, title: string) {
  return page.locator(".dv-tab").filter({ has: page.getByText(title, { exact: true }).and(page.locator(".pane-tab-title")) });
}

function openDraft(page: Page) {
  return page.getByRole("button", { name: "Open draft", exact: true }).click();
}

for (const source of ["browser", "native"] as const) {
  test(`${source} window focus controls pane activation without changing its tab or draft`, async ({ page }) => {
    if (source === "native") {
      await page.addInitScript(() => {
        Object.assign(window, { __TAURI__: { window: { getCurrentWindow: () => ({
          setTitle: async () => {},
          isFocused: async () => true,
          onFocusChanged: async (callback: (event: { payload: boolean }) => void) => {
            const listener = (e: Event) => callback({ payload: (e as CustomEvent<boolean>).detail });
            window.addEventListener("fixture-focus", listener);
            return () => window.removeEventListener("fixture-focus", listener);
          },
        }) } } });
      });
    }
    await page.goto("/test/fixtures/windows.html");
    await openDraft(page);
    const pane = page.locator("[data-window-id]");
    const field = pane.getByRole("textbox");
    const tab = page.getByRole("tab", { name: "Draft 1", exact: true });
    await field.fill("keep my draft");
    await field.evaluate(el => (el as HTMLInputElement).select());
    const notify = (focus: boolean) => page.evaluate(({ source, focus }) => {
      window.dispatchEvent(source === "native" ? new CustomEvent("fixture-focus", { detail: focus }) :
        new Event(focus ? "focus" : "blur"));
    }, { source, focus });
    await expect(pane).toHaveAttribute("data-active", "true");
    const marker = await tab.evaluate(el => getComputedStyle(el).boxShadow);
    await notify(false);
    await expect(pane).toHaveAttribute("data-active", "false");
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).not.toHaveCSS("box-shadow", marker);
    expect(await field.evaluate(el => (el as HTMLInputElement).selectionStart === (el as HTMLInputElement).selectionEnd)).toBe(true);
    await notify(true);
    await expect(pane).toHaveAttribute("data-active", "true");
    await expect(tab).toHaveCSS("box-shadow", marker);
    await expect(field).toHaveValue("keep my draft");
  });
}

function savedDraft(page: Page, id: string) {
  return page.evaluate(({ key, id }) => JSON.parse(localStorage.getItem(key) ?? "null")?.boards.unimux.windows[id], { key: storageKey, id });
}

test("a notice delivered during pane activation uses the new active tab immediately", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  await page.getByRole("button", { name: "Open draft in split", exact: true }).click();
  const draft = page.locator("[data-window-id]").filter({ has: page.getByRole("textbox", { name: "Draft 1 text" }) });
  await expect(draft).toHaveAttribute("data-active", "false");
  const request = page.getByRole("button", { name: "Request attention for first draft" });
  async function navigateAndNotify(direction: "Left" | "Right") {
    await request.evaluate((button, direction) => {
      const arrow = "Arrow" + direction;
      const mac = /Mac/.test(navigator.platform);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: arrow, code: arrow, altKey: true, metaKey: mac, ctrlKey: !mac, cancelable: true }));
      (button as HTMLButtonElement).click();
    }, direction);
  }
  await navigateAndNotify("Left");
  await expect(draft).toHaveAttribute("data-active", "true");
  const tab = page.getByRole("tab", { name: "Draft 1", exact: true });
  await expect(tab).not.toHaveAccessibleDescription("1 unread notice");
  await navigateAndNotify("Right");
  await expect(draft).toHaveAttribute("data-active", "false");
  await expect(tab).toHaveAccessibleDescription("1 unread notice");
});

test("the Window API requests attention for an arbitrary registered window", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  const first = page.locator(".window-host").filter({ has: page.getByRole("textbox", { name: "Draft 1 text" }) });
  await expect(first).toBeVisible();
  const ring = first.locator('[data-attention="unread"]');
  const flash = first.locator('[data-attention="flash"]');
  const attention = page.getByRole("button", { name: "Request attention for first draft" });
  await attention.click();
  await expect(ring).toHaveCount(0);
  await page.getByRole("button", { name: "Open draft in split", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Draft 2 text" })).toBeVisible();
  await attention.click();
  await expect(ring).toBeVisible();
  const selectedTab = page.getByRole("tab", { name: "Draft 1", exact: true });
  await expect(selectedTab).toHaveAttribute("aria-selected", "true");
  await expect(selectedTab).toHaveAccessibleDescription("1 unread notice");
  await expect.poll(() => selectedTab.locator(".pane-tab").evaluate(el => getComputedStyle(el, "::after").content)).toBe("none");
  await expect(page.locator('[data-attention="unread"]')).toHaveCount(1);
  await page.locator(".dv-groupview").filter({ has: selectedTab }).locator(".dv-void-container").click();
  await expect(ring).toBeVisible();
  await page.getByRole("tab", { name: "Draft 2", exact: true }).click();
  await expect(ring).toBeVisible();
  await selectedTab.click();
  await expect(ring).toHaveCount(0);
  await expect(flash).toBeVisible();
  await expect(flash).toHaveCount(0);
});

test("a registered window owns state across moves, workspace switches, reload, and close", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await page.getByRole("button", { name: "New tab in Layout pane", exact: true }).click();
  await expect(page.locator('[data-content="Tab 1"]')).toHaveText("Fixture tab.");
  await page.getByRole("button", { name: "Close Tab 1" }).click();
  await openDraft(page);
  const first = page.locator("[data-window-id]").filter({ has: page.getByRole("textbox", { name: "Draft 1 text" }) });
  await expect(first).toHaveAttribute("data-active", "true");
  await expect(first).toHaveAttribute("data-visible", "true");
  const firstId = await first.getAttribute("data-window-id");
  await first.getByRole("textbox").fill("first draft");
  await expect(first.locator("output")).toHaveText("1");
  await first.getByRole("button", { name: "Rename Draft 1" }).click();

  await page.getByRole("button", { name: "Open draft in split", exact: true }).click();
  const second = page.locator("[data-window-id]").filter({ has: page.getByRole("textbox", { name: "Draft 2 text" }) });
  await expect(second).toHaveAttribute("data-active", "true");
  const secondId = await second.getAttribute("data-window-id");
  expect(firstId).not.toBe(secondId);
  await expect(page.locator(`[data-window-id="${firstId}"]`)).toHaveAttribute("data-active", "false");
  await expect(page.locator(`[data-window-id="${firstId}"]`)).toHaveAttribute("data-visible", "true");

  const firstPane = page.locator(".dv-groupview").filter({ has: tab(page, "Draft 1 renamed") });
  await tab(page, "Draft 2").dragTo(firstPane.locator(".dv-void-container"));
  await expect(firstPane.locator(".pane-tab-title")).toHaveText(["Layout", "Notes", "Draft 1 renamed", "Draft 2"]);
  await expect(second).toHaveAttribute("data-window-id", secondId!);
  await second.getByRole("textbox").fill("second draft");
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await page.getByRole("button", { name: "unimux", exact: true }).click();
  await expect(second.getByRole("textbox")).toHaveValue("second draft");

  await page.reload();
  await expect(second.getByRole("textbox")).toHaveValue("second draft");
  await tab(page, "Draft 1 renamed").click();
  const restoredFirst = page.locator(`[data-window-id="${firstId}"]`);
  await expect(restoredFirst.getByRole("textbox")).toHaveValue("first draft");
  await expect(restoredFirst.locator("output")).toHaveText("1");
  await page.getByRole("button", { name: "Close Draft 1 renamed" }).click();
  await page.reload();
  await expect(tab(page, "Draft 1 renamed")).toHaveCount(0);
  await expect(second.getByRole("textbox")).toHaveValue("second draft");
  const windows = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).boards.unimux.windows, storageKey);
  expect(Object.keys(windows)).not.toContain(firstId);
  expect(Object.keys(windows)).toContain(secondId);
});

test("an unknown window kind stays in its tab while the other windows restore", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  const draft = page.locator("[data-window-id]");
  const id = await draft.getAttribute("data-window-id");

  await page.addInitScript(({ key, id }) => {
    const catalog = JSON.parse(localStorage.getItem(key)!);
    catalog.boards.unimux.windows[id!].kind = "unregistered";
    localStorage.setItem(key, JSON.stringify(catalog));
  }, { key: storageKey, id });

  await page.reload();
  await expect(page.getByRole("tabpanel", { name: "Draft 1" }).getByRole("status")).toHaveText("Unable to open this tab.");
  await expect(tab(page, "Draft 1")).toBeVisible();
  await expect(page.locator('[data-content="Scratchpad"]')).toBeVisible();
  await tab(page, "Layout").click();
  await expect(page.locator('[data-content="Layout"]')).toBeVisible();
});

test("a damaged layout falls back to a stack with the saved windows", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  await page.getByRole("textbox", { name: "Draft 1 text" }).fill("recover this draft");

  await page.addInitScript((key) => {
    const catalog = JSON.parse(localStorage.getItem(key)!);
    catalog.boards.unimux.layout = { panels: {} };
    localStorage.setItem(key, JSON.stringify(catalog));
  }, storageKey);
  await page.reload();

  await expect(page.locator(".dv-groupview")).toHaveCount(1);
  await expect(page.locator(".pane-tab-title")).toHaveText(["Layout", "Notes", "Scratchpad", "Preview", "Draft 1"]);
  await expect(page.getByRole("textbox", { name: "Draft 1 text" })).toHaveValue("recover this draft");
});

test("keyboard close removes window records and keeps focus in the tab list", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  for (const [index, key] of ["Delete", "Backspace"].entries()) {
    await openDraft(page);
    const title = `Draft ${index + 1}`;
    const id = (await page.locator("[data-window-id]").getAttribute("data-window-id"))!;
    await page.getByRole("textbox", { name: `${title} text` }).fill("discard this state");
    await expect.poll(async () => (await savedDraft(page, id))?.state.text).toBe("discard this state");
    await tab(page, title).press(key);
    await expect(tab(page, title)).toHaveCount(0);
    await expect(tab(page, "Layout")).toBeFocused();
    await expect(tab(page, "Layout")).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => savedDraft(page, id)).toBeUndefined();
  }

  await page.addInitScript((key) => {
    const catalog = JSON.parse(localStorage.getItem(key)!);
    catalog.boards.unimux.layout = { panels: {} };
    localStorage.setItem(key, JSON.stringify(catalog));
  }, storageKey);
  await page.reload();
  await expect(page.locator(".pane-tab-title")).toHaveText(["Layout", "Notes", "Scratchpad", "Preview"]);
});

for (const supportsLocks of [true, false]) {
  test(`a second page cannot overwrite a newer draft ${supportsLocks ? "with Web Locks" : "without Web Locks"}`, async ({ page, context }) => {
    if (!supportsLocks) await context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    await page.goto("/test/fixtures/windows.html");
    await openDraft(page);
    const id = (await page.locator("[data-window-id]").getAttribute("data-window-id"))!;
    const draft = page.getByRole("textbox", { name: "Draft 1 text" });
    await draft.fill("original draft");
    await expect.poll(async () => (await savedDraft(page, id))?.state.text).toBe("original draft");

    const second = await context.newPage();
    await second.goto("/test/fixtures/windows.html");
    await expect(second.getByRole("textbox", { name: "Draft 1 text" })).toHaveValue("original draft");
    if (supportsLocks) await expect(second.getByText("Another window is saving workspaces.", { exact: false })).toBeVisible();

    await draft.fill("newer draft");
    await expect.poll(async () => (await savedDraft(page, id))?.state.text).toBe("newer draft");
    const conflict = second.getByText("Workspaces changed in another window.", { exact: false });
    await expect(conflict).toBeVisible();
    await second.getByRole("button", { name: "Hide sidebar" }).click();
    await second.reload();
    await expect(second.getByRole("textbox", { name: "Draft 1 text" })).toHaveValue("newer draft");
    await expect(second.getByRole("button", { name: "Hide sidebar" })).toBeVisible();
    await second.close();
  });
}

test("invalid and oversized state leave the last valid state available", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  const draft = page.getByRole("textbox", { name: "Draft 1 text" });
  await draft.fill("valid draft");
  await page.getByRole("button", { name: "Try invalid state" }).click();
  await expect(page.getByText("Unable to save this tab. Its state is invalid.")).toBeVisible();
  await expect(draft).toHaveValue("valid draft");
  await page.getByRole("button", { name: "Try oversized state" }).click();
  await expect(page.getByText("Unable to save this tab. Its state exceeds 64 KiB.")).toBeVisible();
  await expect(draft).toHaveValue("valid draft");
  await page.getByRole("button", { name: "Dismiss tab save error" }).click();
  await expect(page.getByText("Unable to save this tab.", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await page.reload();
  await expect(draft).toHaveValue("valid draft");
  await expect(page.getByRole("button", { name: "Show sidebar" })).toBeVisible();
});

test("a storage failure is visible and the next successful save includes the draft", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  const id = (await page.locator("[data-window-id]").getAttribute("data-window-id"))!;
  const draft = page.getByRole("textbox", { name: "Draft 1 text" });
  await draft.fill("original draft");
  await expect.poll(async () => (await savedDraft(page, id))?.state.text).toBe("original draft");

  await page.evaluate((key) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (item, value) {
      if (item === key) throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      setItem.call(this, item, value);
    };
    window.addEventListener("restore-test-storage", () => { Storage.prototype.setItem = setItem; }, { once: true });
  }, storageKey);
  await draft.fill("unsaved draft");
  const alert = page.getByText("Unable to save workspaces.", { exact: false });
  await expect(alert).toBeVisible();
  expect((await savedDraft(page, id)).state.text).toBe("original draft");

  await page.evaluate(() => window.dispatchEvent(new Event("restore-test-storage")));
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await expect(alert).toHaveCount(0);
  await page.reload();
  await expect(draft).toHaveValue("unsaved draft");
});

test("a window component that fails to render leaves its tab and neighbors usable", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  await page.getByRole("textbox", { name: "Draft 1 text" }).fill("throw on render");
  await expect(page.getByRole("tabpanel", { name: "Draft 1" }).getByRole("status")).toHaveText("Unable to open this tab.");
  await expect(page.getByRole("heading", { name: "unimux" })).toBeVisible();
  await page.getByRole("button", { name: "Close Draft 1" }).click();
  await tab(page, "Layout").click();
  await expect(page.locator('[data-content="Layout"]')).toBeVisible();
});

test("an unread tab keeps its geometry and marks the workspace and overflow menu", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 650 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/test/fixtures/windows.html");
  const open = page.getByRole("button", { name: "Open draft", exact: true });
  await open.click();
  await open.click();
  const tab = page.getByRole("tab", { name: "Draft 1", exact: true });
  const workspace = page.getByRole("button", { name: "unimux", exact: true });
  const geometry = () => tab.evaluate(tab => [tab, tab.querySelector(".pane-tab-title")!, tab.querySelector(".tab-close")!]
    .map(el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
  const before = await geometry();
  const background = await tab.evaluate(el => getComputedStyle(el).backgroundColor);
  const color = await tab.evaluate(el => getComputedStyle(el).color);
  const ringColor = await tab.evaluate(el => {
    const probe = document.createElement("span");
    probe.style.color = "var(--attention-ring)";
    el.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const ring = (target: Locator) => target.evaluate(el => {
    const style = getComputedStyle(el, "::after");
    return [style.borderTopColor, style.borderTopStyle, style.borderWidth, style.borderRadius, style.inset, style.animationName, style.pointerEvents];
  });
  const expectedRing = [ringColor, "solid", "2px 2px 0px", "4px 4px 0px 0px", "0px", "none", "none"];
  await page.getByRole("button", { name: "Request attention for first draft" }).click();
  await expect.poll(() => ring(tab.locator(".pane-tab"))).toEqual(expectedRing);
  await expect(tab).toHaveCSS("background-color", background);
  await expect(tab).toHaveCSS("color", color);
  await expect(tab).toHaveAccessibleDescription("1 unread notice");
  await expect(workspace).toHaveAccessibleDescription("1 unread notice");
  expect(await geometry()).toEqual(before);

  for (let i = 0; i < 6; i++) await open.click();
  const overflow = page.locator(".dv-tabs-and-actions-container:has([data-clipped-notice]) .dv-tabs-overflow-dropdown-default");
  await expect(overflow).toBeVisible();
  await expect.poll(() => ring(overflow)).toEqual(expectedRing);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => ring(overflow)).toEqual(expectedRing);
  await overflow.click();
  const row = page.locator(".dv-tabs-overflow-container .dv-tab").filter({ hasText: "Draft 1," });
  await expect(row).toBeVisible();
  await expect.poll(() => ring(row.locator(".popup-row"))).toEqual(expectedRing);
  await row.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(workspace.locator(".workspace-notices")).toBeHidden();
  await expect.poll(() => tab.locator(".pane-tab").evaluate(el => getComputedStyle(el, "::after").content)).toBe("none");
});

test("only clipped tab titles show a tooltip and it stays inside its split pane", async ({ page }) => {
  await page.goto("/test/fixtures/windows.html");
  await openDraft(page);
  await page.getByRole("button", { name: "Open draft in split" }).click();
  const label = page.locator(".pane-tab-title").filter({ hasText: "Draft 2" });
  await label.hover();
  await page.waitForTimeout(500);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  for (let i = 0; i < 6; i++) await page.getByRole("button", { name: /^Rename Draft 2/ }).click();
  await label.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toHaveText("Draft 2" + " renamed".repeat(6));
  const box = await label.locator("xpath=ancestor::*[contains(@class,'dv-groupview')][1]").boundingBox();
  await expect.poll(async () => {
    const rect = await tip.boundingBox();
    return !!box && !!rect && rect.x >= box.x && rect.x + rect.width <= box.x + box.width + 1 &&
      rect.y >= box.y && rect.y + rect.height <= box.y + box.height + 1;
  }).toBe(true);
});
