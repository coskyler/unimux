import { expect, test, type Page } from "@playwright/test";
import { themes } from "../src/design/theme";
import type { WorkspaceBoardState } from "../src/workspaces";

interface HostCall {
  command: string;
  arguments?: {
    id?: string;
    newWindow?: boolean;
    patch?: { sidebarWidth?: number; workspace?: { board: WorkspaceBoardState } };
  };
}

test("a failed bootstrap asks the desktop host to present the startup error", async ({page}) => {
  await page.addInitScript(() => {
    const calls: string[] = [];
    Object.assign(window, { desktopCalls: calls, __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "desktop-test" }) },
      event: { listen: async () => () => {} },
      core: { invoke: async (command: string) => {
        calls.push(command);
        if (command === "desktop_bootstrap") throw new Error("Catalog unavailable");
      } },
    } });
  });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Catalog unavailable");
  expect(await page.evaluate(() => Reflect.get(window, "desktopCalls"))).toContain("desktop_startup_failed");
});

async function desktop(page: Page, failOpen = false) {
  await page.addInitScript((failOpen) => {
    const id = "unimux";
    const calls: { command: string; arguments?: Record<string, unknown> }[] = [];
    Object.assign(window, { desktopCalls: calls });
    let revision = 0;
    let created = false;
    let opened = false;
    Object.assign(window, {
      __TAURI__: {
        window: { getCurrentWindow: () => ({ label: "desktop-test", setTitle: async () => {} }) },
        event: { async listen(name: string, handler: (event: {payload:unknown}) => void) {
          const listener = (event: Event) => handler({payload:(event as CustomEvent).detail});
          window.addEventListener(name, listener);
          return () => window.removeEventListener(name, listener);
        } },
        core: {
          async invoke(command: string, args?: Record<string, unknown>) {
            calls.push({ command, arguments: args });
            if (command === "desktop_bootstrap") return {
              shell: {
                activeId: id,
                sidebarVisible: true,
                workspaces: [{ id, name: id }],
              },
              revision,
              board: { windows: {} },
            };
            if (command === "desktop_save") return ++revision;
            if (command === "desktop_workspaces") return created
              ? [{id,name:id,open:opened},{id:"workspace-new",name:"Workspace 1",open:true}]
              : [{ id, name: id, open: true }];
            if (command === "desktop_open_workspace" && args?.newWindow && args.id === id) {
              if (failOpen) throw new Error("Unable to create window");
              opened = true;
              if (created) return null;
              return {
                shell: { activeId: "", sidebarVisible: true, workspaces: [{ id, name: id, open: true }] },
                revision: 0, board: { windows: {} },
              };
            }
            if (command === "desktop_create_workspace") {
              created = true;
              return {
                shell: {activeId:"workspace-new",sidebarVisible:true,workspaces:[{id,name:id},{id:"workspace-new",name:"Workspace 1"}]},
                revision:0,board:{windows:{}},
              };
            }
            if (command === "desktop_delete_workspace" || command === "desktop_reorder_workspace") {
              throw new Error("Unable to save catalog");
            }
          },
        },
      },
    });
  }, failOpen);
  await page.goto("/test/fixtures/layout.html");
  await expect(page.locator(".app-chrome").getByRole("button", { name: "New workspace", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "New window", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Layout", exact: true })).toBeVisible();
}

test("native workspace and window shortcuts dispatch through the shared registry", async ({page}) => {
  await desktop(page);
  const calls = () => page.evaluate(() => (window as Window & {desktopCalls?: HostCall[]}).desktopCalls ?? []);
  await expect.poll(async()=> (await calls()).some(call=>call.command === "desktop_ready")).toBe(true);
  const trigger = (command:string) => page.evaluate(command=>window.dispatchEvent(new CustomEvent("desktop-shortcut",{detail:command})),command);
  await trigger("newTab");
  const pane = page.getByRole("tablist").filter({has:page.getByRole("tab",{name:"Layout"})});
  await expect(pane.getByRole("tab", {name:"Tab 1", selected:true})).toBeFocused();
  await expect(page.getByRole("tablist")).toHaveCount(3);
  await trigger("openSettings");
  await expect.poll(async()=> (await calls()).some(call=>call.command === "desktop_open_settings")).toBe(true);
  await trigger("newWindow");
  await expect.poll(async()=> (await calls()).filter(call=>call.command === "desktop_new_window").length).toBe(1);
  await expect(page.locator(".app")).not.toHaveAttribute("inert", "");
  await trigger("newWorkspace");
  await expect(page.getByRole("textbox", {name:"Workspace name"})).toBeFocused();
  await expect.poll(async()=> (await calls()).filter(call=>call.command === "desktop_create_workspace").length).toBe(1);
});

test("each Settings open gives the native window the current theme canvas before first paint", async ({ page }) => {
  await desktop(page);
  for (const theme of themes) {
    const { canvas, args } = await page.evaluate(theme => {
      const root = document.documentElement;
      root.dataset.unimuxTheme = theme;
      const canvas = getComputedStyle(root).getPropertyValue("--canvas").trim();
      window.dispatchEvent(new CustomEvent("desktop-shortcut", { detail: "openSettings" }));
      const calls: HostCall[] = Reflect.get(window, "desktopCalls");
      return { canvas, args: calls.findLast(call => call.command === "desktop_open_settings")?.arguments };
    }, theme);
    expect(canvas).toMatch(/^#[\da-f]{6}$/i);
    expect(args).toEqual({ canvas });
  }
});

test("desktop sidebar resizing saves the window width through the existing catalog", async ({page}) => {
  await desktop(page);
  const sidebar = page.getByRole("complementary",{name:"Workspace sidebar"});
  const initial = await sidebar.evaluate(node=>Math.round(node.getBoundingClientRect().width));
  const bounds = (await page.getByRole("separator",{name:"Resize workspace sidebar"}).boundingBox())!;
  const x = bounds.x + bounds.width/2, y = bounds.y + bounds.height/2;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x+90,y,{steps:6});
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => {
    const calls = (window as Window & {desktopCalls?:HostCall[]}).desktopCalls ?? [];
    return calls.filter(call=>call.command === "desktop_save").at(-1)?.arguments?.patch?.sidebarWidth;
  })).toBe(initial+90);
});

test("the desktop tab menu only offers pane splits", async ({ page }) => {
  await desktop(page);
  const tab = page.getByRole("tab", { name: "Layout", exact: true });
  await tab.click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["Split right", "Split down"]);
  await page.keyboard.press("Escape");
  await expect(tab).toBeFocused();
});

test("opening the active workspace in a new window saves the entire layout and keeps its sidebar row", async ({ page }) => {
  await desktop(page);
  const row = page.getByRole("button", { name: "unimux", exact: true });
  const action = page.getByRole("menuitem", { name: "Open in New Window" });
  const notes = page.getByRole("tab", { name: "Notes", exact: true });
  await notes.click();
  await expect(notes).toHaveAttribute("aria-selected", "true");
  await row.click({ button: "right" });
  await expect(action).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await expect(notes).toHaveAttribute("aria-selected", "true");
  await row.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await expect(action).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Create a workspace" })).toBeVisible();
  await expect(row).toHaveAttribute("aria-description", "Open in another window");
  const calls = await page.evaluate(() => (window as Window & { desktopCalls?: HostCall[] }).desktopCalls ?? []);
  const index = calls.findIndex(call => call.command === "desktop_open_workspace");
  expect(calls[index]?.arguments).toEqual({ id: "unimux", newWindow: true });
  const saved = calls.slice(0, index).findLast(call => call.arguments?.patch?.workspace)?.arguments?.patch?.workspace?.board;
  expect(Object.keys(saved!.windows).sort()).toEqual(["Layout", "Notes", "Preview", "Scratchpad"]);
  expect(saved?.focusHistory?.[0]?.tabs[0]).toBe("Notes");
});

test("opening a closed workspace in a new window leaves the current workspace selected", async ({ page }) => {
  await desktop(page);
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await page.getByRole("textbox", { name: "Workspace name" }).press("Escape");
  const row = page.getByRole("button", { name: "unimux", exact: true });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in New Window" }).click();
  await expect(row).toHaveAttribute("aria-description", "Open in another window");
  await expect(page.getByRole("button", { name: "Workspace 1" })).toHaveAttribute("aria-current", "page");
});

test("a failed window creation leaves the active workspace intact", async ({ page }) => {
  await desktop(page, true);
  await page.getByRole("button", { name: "unimux", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in New Window" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Unable to create window" })).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(3);
  await expect(page.getByRole("tab")).toHaveCount(4);
});

test("a failed workspace deletion restores its last tab", async ({ page }) => {
  await desktop(page);
  for (const title of ["Layout", "Notes", "Scratchpad", "Preview"]) {
    await page.getByRole("button", { name: `Close ${title}`, exact: true }).click();
  }
  await expect(page.getByRole("alert").filter({ hasText: "Unable to save catalog" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Preview", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: "unimux", exact: true })).toHaveAttribute("aria-current", "page");
});

test("a rejected reorder restores the saved order without switching workspaces", async ({ page }) => {
  await desktop(page);
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await page.getByRole("textbox", { name: "Workspace name" }).press("Escape");
  const rows = page.getByRole("navigation", { name: "Workspaces" }).getByRole("button");
  await rows.first().dragTo(rows.last(), { steps: 12 });
  await expect(page.getByRole("alert").filter({ hasText: "Unable to save catalog" })).toBeVisible();
  await expect(rows).toHaveText(["unimux", "Workspace 1"]);
  await expect(rows.last()).toHaveAttribute("aria-current", "page");
});

test("desktop windows share workspace order and highlight only their own workspace", async ({ page, context }) => {
  const second = await context.newPage();
  const active = new Map([[page, "unimux"], [second, "experiments"]]);
  const names = new Map([["unimux", "unimux"], ["experiments", "Experiments"], ["scratch", "Scratch"]]);
  let focused: Page | undefined;
  const workspaces = () => Array.from(names, ([id, name]) => ({ id, name, open: [...active.values()].includes(id) }));
  const emitChange = () => Promise.all([...active.keys()].map((target) =>
    target.evaluate(() => window.dispatchEvent(new Event("desktop-catalog-changed"))),
  ));
  const view = (window: Page) => ({
    shell: { workspaces: workspaces(), activeId: active.get(window), sidebarVisible: true },
    board: { windows: {} },
    revision: 0,
  });

  for (const [index, target] of [page, second].entries()) {
    await target.exposeBinding("invokeDesktopTest", async (_, command: string, args?: { id: string; name?: string; beforeId?: string }) => {
      switch (command) {
        case "desktop_bootstrap": return view(target);
        case "desktop_workspaces": return workspaces();
        case "desktop_save": return 1;
        case "desktop_open_workspace": {
          const owner = [...active].find(([, id]) => id === args?.id)?.[0];
          if (owner) {
            focused = owner;
            return null;
          }
          active.set(target, args!.id);
          await emitChange();
          return view(target);
        }
        case "desktop_rename_workspace":
          names.set(args!.id, args!.name!);
          await emitChange();
          return;
        case "desktop_reorder_workspace": {
          const entries = [...names].filter(([id]) => id !== args!.id);
          const index = args!.beforeId ? entries.findIndex(([id]) => id === args!.beforeId) : entries.length;
          entries.splice(index, 0, [args!.id, names.get(args!.id)!]);
          names.clear();
          for (const [id, name] of entries) names.set(id, name);
          await emitChange();
          return;
        }
        case "desktop_delete_workspace": {
          const order = [...names.keys()];
          const index = order.indexOf(args!.id);
          names.delete(args!.id);
          const candidates = [...order.slice(index + 1), ...order.slice(0, index).reverse()];
          const replacement = candidates.find((id) => ![...active.values()].includes(id)) ?? "";
          active.set(target, replacement);
          await emitChange();
          return view(target);
        }
        default: return;
      }
    });
    await target.addInitScript((label) => {
      const testWindow = window as Window & { invokeDesktopTest?: (command: string, args: unknown) => Promise<unknown> };
      Object.assign(window, {
        __TAURI__: {
          window: { getCurrentWindow: () => ({ label, setTitle: async () => {} }) },
          core: { invoke: testWindow.invokeDesktopTest },
          event: { async listen(name: string, handler: () => void) {
            window.addEventListener(name, handler);
            return () => window.removeEventListener(name, handler);
          } },
        },
      });
    }, `desktop-test-${index}`);
    await target.goto("/test/fixtures/layout.html");
  }

  const link = (window: Page, name: string) => window.getByRole("navigation", { name: "Workspaces" })
    .getByRole("button", { name, exact: true });
  const expectMarker = (window: Page, name: string, open: boolean) =>
    expect(window.locator(".workspace-row").filter({ has: window.getByRole("button", { name, exact: true }) }))
      .toHaveCSS("content", open ? '""' : "none", { pseudo: "before" });

  for (const window of [page, second]) {
    await expectMarker(window, "unimux", true);
    await expectMarker(window, "Experiments", true);
    await expectMarker(window, "Scratch", false);
    await expect(link(window, "Open workspace")).toHaveCount(0);
  }
  await expect(link(page, "unimux")).toHaveAttribute("aria-current", "page");
  await expect(link(second, "Experiments")).toHaveAttribute("aria-current", "page");

  await page.keyboard.press("ControlOrMeta+2");
  await expect.poll(() => focused).toBe(second);
  focused = undefined;
  await link(page, "Experiments").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Focus Window" }).click();
  await expect.poll(() => focused).toBe(second);
  await link(second, "Experiments").dragTo(link(second, "unimux"), { steps: 12 });
  for (const window of [page, second]) {
    await expect(window.getByRole("navigation", { name: "Workspaces" }).getByRole("button"))
      .toHaveText(["Experiments", "unimux", "Scratch"]);
  }
  await expect(link(page, "unimux")).toHaveAttribute("aria-current", "page");
  await expect(link(second, "Experiments")).toHaveAttribute("aria-current", "page");
  await link(page, "Scratch").click();
  await expect(link(page, "Scratch")).toHaveAttribute("aria-current", "page");
  await expectMarker(second, "Scratch", true);
  await expectMarker(second, "unimux", false);

  await link(second, "unimux").click({ button: "right" });
  await second.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const name = second.getByRole("textbox", { name: "Workspace name" });
  await name.fill("Main");
  await name.press("Enter");
  await expect(link(page, "Main")).toBeVisible();

  await page.getByRole("tab", { name: "Tab 1", exact: true }).press("Delete");
  await expect(link(page, "Main")).toHaveAttribute("aria-current", "page");
  await expect(link(second, "Scratch")).toHaveCount(0);
  await second.getByRole("tab", { name: "Tab 1", exact: true }).press("Delete");
  await expect(second.getByRole("heading", { name: "Create a workspace", exact: true })).toBeVisible();
  await expect(link(page, "Experiments")).toHaveCount(0);
  await link(second, "Main").click();
  await expect.poll(() => focused).toBe(page);
  await expect(second.getByRole("heading", { name: "Create a workspace", exact: true })).toBeVisible();
  await page.close();
  active.delete(page);
  await emitChange();
  await expectMarker(second, "Main", false);
  await expect(second.getByRole("heading", { name: "Create a workspace", exact: true })).toBeVisible();
});

test("deletion keeps the source pane visible until the desktop switches workspaces", async ({ page }) => {
  await page.addInitScript(() => {
    const hostWindow = window as Window & {
      releaseWorkspaceChange?: () => void;
    };
    const workspace = (id: string, name: string) => ({ id, name, open: true });
    const view = (id: string, name: string) => ({
      shell: { activeId: id, sidebarVisible: true, workspaces: [workspace(id, name)] },
      board: { windows: {} },
      revision: 0,
    });
    let current = view("scratch", "Scratch");
    Object.assign(window, {
      __TAURI__: {
        window: { getCurrentWindow: () => ({ label: "desktop-test", setTitle: async () => {} }) },
        event: { listen: async () => () => {} },
        core: { async invoke(name: string) {
          if (name === "desktop_bootstrap") return current;
          if (name === "desktop_workspaces") return current.shell.workspaces;
          if (name === "desktop_save") return 1;
          if (name === "desktop_delete_workspace") {
            await new Promise<void>((release) => { hostWindow.releaseWorkspaceChange = release; });
            current = view("experiments", "Experiments");
            return current;
          }
        } },
      },
    });
  });

  await page.goto("/test/fixtures/layout.html");
  const pane = page.locator('.pane-content');
  await expect(pane).toBeVisible();
  await page.getByRole("button", { name: "Close Tab 1", exact: true }).click();
  await page.waitForFunction(() => !!(window as Window & { releaseWorkspaceChange?: () => void }).releaseWorkspaceChange);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(pane).toBeVisible();
  await expect(page.locator("h1")).toHaveText("Scratch");
  await page.evaluate(() => (window as Window & { releaseWorkspaceChange?: () => void }).releaseWorkspaceChange?.());
  await expect(page.getByRole("heading", { name: "Experiments", exact: true })).toBeVisible();
  await expect(pane).toBeVisible();
});
