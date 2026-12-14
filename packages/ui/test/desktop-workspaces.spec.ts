import { expect, test, type Page } from "@playwright/test";
import type { SerializedDockview, SerializedDockviewGroup } from "dockview-react";
import type { WorkspaceBoardState } from "../src/workspaces";

interface HostCall {
  command: string;
  arguments?: {
    request?: { revision: number; group: SerializedDockviewGroup; remainingLayout?: SerializedDockview };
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

async function desktop(page: Page, failMove = false, workspaceId = "unimux") {
  await page.addInitScript(({ fail, id }) => {
    const calls: { command: string; arguments?: Record<string, unknown> }[] = [];
    Object.assign(window, { desktopCalls: calls });
    let revision = 0;
    let created = false;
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
              stagedGroup: null,
              staged: false,
            };
            if (command === "desktop_save") return ++revision;
            if (command === "desktop_workspaces") return created
              ? [{id,name:id,open:false},{id:"workspace-new",name:"Workspace 1",open:true}]
              : [{ id, name: id, open: true }];
            if (command === "desktop_create_workspace") {
              created = true;
              return {
                shell: {activeId:"workspace-new",sidebarVisible:true,workspaces:[{id,name:id},{id:"workspace-new",name:"Workspace 1"}]},
                revision:0,board:{windows:{}},stagedGroup:null,staged:false,
              };
            }
            if (command === "desktop_delete_workspace" || command === "desktop_reorder_workspace") {
              throw new Error("Unable to save catalog");
            }
            if (command === "desktop_detach_pane") {
              if (fail) throw new Error("Unable to create the new window");
              if (id === "scratch") return {
                shell: { activeId: "", sidebarVisible: true, workspaces: [] },
                revision: 0,
                board: { windows: {} },
                stagedGroup: null,
                staged: false,
              };
              return ++revision;
            }
          },
        },
      },
    });
  }, { fail: failMove, id: workspaceId });
  await page.goto("/test/fixtures/layout.html");
  await expect(page.locator(".app-chrome").getByRole("button", { name: "New workspace", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "New window", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: workspaceId === "unimux" ? "Layout" : "Tab 1", exact: true })).toBeVisible();
}

async function movePane(page: Page, tab = "Layout") {
  await page.getByRole("tab", { name: tab, exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move Pane to New Window" }).click();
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

test("desktop pane transfer keeps the tab IDs and saves the source before moving", async ({ page }) => {
  await desktop(page);
  await page.getByRole("tab", { name: "Notes", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Notes", exact: true })).toHaveAttribute("aria-selected", "true");
  await movePane(page);
  await expect(page.getByRole("tab", { name: "Layout", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Scratchpad", exact: true })).toBeVisible();
  const calls = await page.evaluate(() => (window as Window & { desktopCalls?: HostCall[] }).desktopCalls ?? []);
  const moveIndex = calls.findIndex(({ command }) => command === "desktop_detach_pane");
  const saved = calls.slice(0, moveIndex).findLast(({ command }) => command === "desktop_save");
  const request = calls[moveIndex]?.arguments?.request;
  expect(request?.revision).toBeGreaterThan(0);
  expect(request?.group.group.views.map((id) => request.group.panels[id]?.title)).toEqual(["Layout", "Notes"]);
  expect(Object.values(request?.remainingLayout?.panels ?? {}).map(({ title }) => title)).toEqual(["Scratchpad", "Preview"]);
  const board = saved?.arguments?.patch?.workspace?.board;
  expect(board?.focusHistory?.[0]).toEqual({ paneId: request?.group.group.id, tabs: ["Notes", "Layout"] });
  const records = board?.windows;
  expect(request?.group.group.views.every((id) => records && Object.hasOwn(records, id))).toBe(true);
});

test("a failed pane transfer restores the tabs and their selected pane", async ({ page }) => {
  await desktop(page, true);
  await movePane(page);
  await expect(page.getByRole("alert").filter({ hasText: "Unable to create the new window" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Layout", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Notes", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Scratchpad", exact: true })).toBeVisible();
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

test("moving the only pane deletes the source and shows the create page", async ({ page }) => {
  await desktop(page, false, "scratch");
  await movePane(page, "Tab 1");
  await expect(page.getByRole("heading", { name: "Create a workspace", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "scratch", exact: true })).toHaveCount(0);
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
    stagedGroup: null,
    staged: false,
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
  await link(page, "Experiments").dragTo(link(page, "unimux"), { steps: 12 });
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

for (const command of ["desktop_delete_workspace", "desktop_detach_pane"]) {
  test(`${command} keeps the source pane visible until the desktop switches workspaces`, async ({ page }) => {
    await page.addInitScript((operation) => {
      const hostWindow = window as Window & {
        releaseWorkspaceChange?: () => void;
      };
      const workspace = (id: string, name: string) => ({ id, name, open: true });
      const view = (id: string, name: string) => ({
        shell: { activeId: id, sidebarVisible: true, workspaces: [workspace(id, name)] },
        board: { windows: {} },
        revision: 0,
        stagedGroup: null,
        staged: false,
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
            if (name === operation) {
              await new Promise<void>((release) => { hostWindow.releaseWorkspaceChange = release; });
              current = view("experiments", "Experiments");
              return current;
            }
          } },
        },
      });
    }, command);

    await page.goto("/test/fixtures/layout.html");
    const pane = page.locator('.pane-content');
    await expect(pane).toBeVisible();
    if (command === "desktop_delete_workspace") {
      await page.getByRole("button", { name: "Close Tab 1", exact: true }).click();
    } else {
      await movePane(page, "Tab 1");
    }
    await page.waitForFunction(() => !!(window as Window & { releaseWorkspaceChange?: () => void }).releaseWorkspaceChange);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(pane).toBeVisible();
    await expect(page.locator("h1")).toHaveText("Scratch");
    await page.evaluate(() => (window as Window & { releaseWorkspaceChange?: () => void }).releaseWorkspaceChange?.());
    await expect(page.getByRole("heading", { name: "Experiments", exact: true })).toBeVisible();
    await expect(pane).toBeVisible();
  });
}
