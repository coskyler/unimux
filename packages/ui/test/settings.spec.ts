import { expect, test, type Page } from "@playwright/test";
import { bindingLabel } from "../src/shortcuts/commands";
import { shortcutGroups } from "../src/shortcuts/catalog";
import { workspaceStorage } from "./fixtures/workspaceStorage";

test.use({ storageState: workspaceStorage });

test("the Settings document paints the saved canvas before the app loads", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("unimux.theme", "Midnight"));
  await page.goto("/");
  const canvas = await page.locator("html").evaluate(root => getComputedStyle(root).backgroundColor);
  await page.route(url => url.pathname === "/src/settings/main.tsx",
    route => route.fulfill({ contentType: "application/javascript", body: "" }));
  await page.goto("/settings.html");
  await expect(page.locator("#root")).toBeEmpty();
  expect(await page.locator("html").evaluate(root => getComputedStyle(root).backgroundColor)).toBe(canvas);
});

test("navigation is ready before the active section loads and switching abandons that section", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let requested = false;
  await page.route(url => url.pathname.endsWith("/settings/Updates.tsx"), async route => {
    requested = true;
    await release.promise;
    await route.continue();
  });
  const commands: string[] = [];
  await page.exposeFunction("record", (command: string) => commands.push(command));
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "settings" }) },
      event: { listen: async () => () => {} },
      core: { invoke: (window as unknown as { record: (command: string) => void }).record },
    } });
  });
  try {
    await page.goto("/settings.html", { waitUntil: "commit" });
    await expect.poll(() => requested).toBe(true);
    await expect.poll(() => commands).toContain("desktop_settings_ready");
    const heading = page.getByRole("heading", { name: "General" });
    await expect(heading).toBeVisible();
    await expect(page.getByRole("heading", { name: "App updates" })).toBeVisible();
    await page.getByRole("button", { name: "Appearance" }).click();
    await expect(page.getByRole("radio").first()).toBeAttached();
  } finally { release.resolve(); }
  await page.getByRole("button", { name: "Shortcuts" }).click();
  await expect(page.getByRole("heading", { name: "Global" })).toBeVisible();
  expect(commands).not.toContain("desktop_update_status");
  await page.getByRole("button", { name: "General", exact: true }).click();
  await expect.poll(() => commands).toContain("desktop_update_status");
});

test("an update stays busy through workspace saves and recovers after a cancelled restart", async ({ page }) => {
  await page.addInitScript(() => {
    let version: string | null = "1.2.3";
    let restarting = false;
    Object.assign(window, { __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "settings" }) },
      event: { listen: async (name: string, callback: (event: { payload: string }) => void) => {
        const handle = (event: Event) => {
          const detail = (event as CustomEvent).detail;
          version = detail.version;
          restarting = false;
          callback({ payload: detail.reason });
        };
        window.addEventListener(name, handle);
        return () => window.removeEventListener(name, handle);
      } },
      core: { invoke: async (command: string, args: { checkNow?: boolean }) => {
        if (command === "desktop_restart_to_update") restarting = true;
        if (command === "desktop_update_status") {
          if (args.checkNow) version = "1.2.4";
          return { version, restarting };
        }
      } },
    } });
  });
  await page.goto("/settings.html#general");
  const cancel = (version: string | null, reason: string) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent("desktop-quit-cancelled", { detail }));
  }, { version, reason });
  const restart = page.getByRole("button", { name: "Restart to update" });
  await restart.press("Enter");
  await expect(page.getByRole("button", { name: "Restarting…" })).toBeDisabled();
  await page.getByRole("button", { name: "Shortcuts" }).press("Enter");
  await page.getByRole("button", { name: "General", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Restarting…" })).toBeDisabled();
  await cancel("1.2.3", "Could not save the workspace.");
  await expect(page.getByRole("alert")).toContainText("Could not save");
  await expect(restart).toBeEnabled();
  await restart.press("Enter");
  await cancel(null, "Download unavailable.");
  await expect(page.getByRole("alert")).toContainText("Download unavailable");
  await page.getByRole("button", { name: "Check for updates" }).press("Enter");
  await expect(page.getByText(/Version 1\.2\.4 is ready/)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(restart).toBeEnabled();
});

async function heldSettings(page: Page) {
  await page.clock.install({ time: new Date("2026-05-04T10:00:00Z") });
  await page.clock.pauseAt(new Date("2026-05-04T10:00:01Z"));
  await page.addInitScript(() => {
    class Channel {
      constructor(readonly receive: (message: unknown) => void) {}
    }
    let channel: Channel;
    const pending = new Map<string, (result: unknown, error?: string) => void>();
    const calls: string[] = [];
    Object.assign(window, { pending, __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "settings" }) },
      event: { listen: async () => () => {} },
      core: { Channel, invoke: async (command: string, args: { frame: string; messages: Channel }) => {
        if (command === "agent_send") {
          const { id, method, params } = JSON.parse(args.frame);
          const receive = channel.receive;
          pending.set(params.loginId ?? method, (result, error) => {
            pending.delete(params.loginId ?? method);
            const response = error ? { error: { code: -32603, message: error } } : { result };
            receive({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, ...response }) });
          });
          calls.push(method);
        } else if (command === "desktop_settings_ready" || command.startsWith("agent_")) calls.push(command);
        document.body.dataset.calls = calls.join(" ");
        if (command === "agent_connect") {
          channel = args.messages;
          return { connectionId: calls.length };
        }
      } },
    } });
  });
  return async function reply(key: string, result: unknown, error?: string) {
    await expect.poll(() => page.evaluate(key => Reflect.get(window, "pending").has(key), key)).toBe(true);
    await page.evaluate(({ key, result, error }) => Reflect.get(window, "pending").get(key)(result, error), { key, result, error });
  };
}

test("fast Hosts responses never show loading, even for one render", async ({ page }) => {
  const reply = await heldSettings(page);
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector(".settings-loading, [role=status]")) document.body.dataset.flash = "yes";
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto("/settings.html#hosts");
  await reply("hosts.list", { enabled: false, available: true, peers: [] });
  await expect(page.getByRole("checkbox", { name: /Use Tailscale/ })).toBeEnabled();
  await page.clock.runFor(1000);
  await expect(page.locator("body")).not.toHaveAttribute("data-flash", "yes");
});

test("a slow host lookup keeps the device row in place", async ({ page }) => {
  const reply = await heldSettings(page);
  await page.setViewportSize({ width: 420, height: 320 });
  await page.goto("/settings.html#hosts");
  const row = page.locator(".settings-key").filter({ hasText: "Use Tailscale" });
  await expect(row).toBeVisible();
  const initial = await row.boundingBox();
  await page.clock.runFor(1000);
  await expect(page.getByRole("status")).toContainText("Loading");
  expect(await row.boundingBox()).toEqual(initial);
  await reply("hosts.list", { enabled: false, available: true, peers: [] });
  await expect(page.getByRole("checkbox", { name: /Use Tailscale/ })).toBeEnabled();
  expect(await row.boundingBox()).toEqual(initial);
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("title models load independently and a slow login never moves the next row", async ({ page }) => {
  const reply = await heldSettings(page);
  await page.setViewportSize({ width: 420, height: 320 });
  await page.goto("/settings.html#agents");
  await reply("logins.list", ["first", "second"].map(id => ({
    id, name: id, providerId: id, providerName: id, providerEnabled: true, available: true, kind: "default", enabled: true,
  })));
  const model = (name: string) => ({ model: name, models: [{ id: name, name }] });
  await reply("second", model("Ready"));
  const second = page.getByRole("button", { name: "second title model" });
  await expect(second).toHaveText("Ready");
  await expect(second).toBeEnabled();
  const bounds = await second.boundingBox();
  await expect(page.getByRole("status")).toHaveCount(0);
  await page.clock.runFor(1000);
  await expect(page.getByRole("status")).toHaveText(/Loading/);
  expect(await second.boundingBox()).toEqual(bounds);
  await reply("first", model("A very long title model name at the narrowest window size"));
  await expect(page.getByRole("button", { name: "first title model" })).toBeEnabled();
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(await second.boundingBox()).toEqual(bounds);
});

test("Providers waits for the expanded login before offering an account action", async ({ page }) => {
  const reply = await heldSettings(page);
  await page.setViewportSize({ width: 680, height: 480 });
  await page.goto("/settings.html#providers");
  await reply("logins.list", [{
    id: "test", name: "Test", providerId: "test", providerName: "Test", canSignIn: true,
    providerEnabled: true, available: true, kind: "default", enabled: true,
  }]);
  await page.getByRole("button", { name: "Manage Test logins" }).click();
  const toggle = page.getByRole("checkbox", { name: "Enable Test" });
  await expect(toggle).toBeVisible();
  const bounds = await toggle.boundingBox();
  expect(await page.getByRole("button", { name: "Sign in" }).count()).toBe(0);
  await page.clock.runFor(1000);
  await expect(page.getByRole("status")).toHaveText(/Loading/);
  await reply("test", { status: "signed_in" });
  await expect(page.getByRole("button", { name: "Sign out" })).toBeEnabled();
  expect(await toggle.boundingBox()).toEqual(bounds);
});

test("a failed account check stays with its login and stops loading", async ({ page }) => {
  const reply = await heldSettings(page);
  await page.goto("/settings.html#providers");
  await reply("logins.list", [{
    id: "test", name: "Test", providerId: "test", providerName: "Test", canSignIn: true,
    providerEnabled: true, available: true, kind: "default", enabled: true,
  }]);
  await page.getByRole("button", { name: "Manage Test logins" }).click();
  await reply("test", null, "Status unavailable");
  await page.clock.runFor(1000);
  const row = page.getByRole("group", { name: "Test logins" });
  await expect(row.getByRole("alert")).toContainText("Status unavailable");
  await expect(row.getByRole("status")).toHaveCount(0);
  await expect(row.getByRole("checkbox")).toBeEnabled();
  const retry = row.getByRole("button", { name: "Retry" });
  await retry.click();
  await expect(retry).toBeDisabled();
  await reply("test", { status: "signed_out" });
  await expect(row.getByRole("button", { name: "Sign in" })).toBeEnabled();
  await expect(row.getByRole("alert")).toHaveCount(0);
});

test("Settings reveals its navigation even when the remembered Hosts tab cannot load yet", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let requested = false;
  await page.route(url => url.pathname.endsWith("/settings/Hosts.tsx"), async route => {
    requested = true;
    await release.promise;
    await route.continue();
  });
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "settings" }) },
      event: { listen: async () => () => {} },
      core: { invoke: async (command: string) => {
        if (command === "desktop_settings_ready") document.body.dataset.ready = "yes";
      } },
    } });
  });
  try {
    await page.goto("/settings.html#hosts", { waitUntil: "commit" });
    await expect(page.locator("body")).toHaveAttribute("data-ready", "yes");
    await expect.poll(() => requested).toBe(true);
    await expect(page.getByRole("heading", { name: "Hosts" })).toBeVisible();
    await expect(page.getByRole("status")).toContainText("Loading");
    await page.getByRole("button", { name: "Appearance" }).click();
    await expect(page.getByRole("heading", { name: "Themes" })).toBeVisible();
  } finally { release.resolve(); }
  await page.getByRole("button", { name: "Hosts" }).click();
  await expect(page.getByRole("checkbox", { name: /Use Tailscale/ })).toBeDisabled();
});

test("a failed Hosts module leaves the other Settings tabs usable", async ({ page }) => {
  await page.route(url => url.pathname.endsWith("/settings/Hosts.tsx"), route => route.abort());
  await page.goto("/settings.html#hosts");
  await expect(page.getByRole("alert")).toContainText("Could not load");
  await page.getByRole("button", { name: "General" }).click();
  await expect(page.getByRole("heading", { name: "App updates" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("only the selected Settings tab requests daemon data and a stalled host list never blocks navigation", async ({ page }) => {
  await heldSettings(page);
  const calls = (expected: string) => expect(page.locator("body")).toHaveAttribute("data-calls", expected);
  const select = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await page.goto("/settings.html");
  await select("Shortcuts");
  await expect(page.getByRole("heading", { name: "Global" })).toBeVisible();
  await calls("desktop_settings_ready");
  await select("Hosts");
  await calls("desktop_settings_ready agent_connect hosts.list");
  await page.clock.runFor(1000);
  await expect(page.getByRole("status")).toContainText("Loading");
  await select("Appearance");
  await expect(page.getByRole("heading", { name: "Themes" })).toBeVisible();
  await calls("desktop_settings_ready agent_connect hosts.list agent_disconnect");
  await select("Providers");
  await calls("desktop_settings_ready agent_connect hosts.list agent_disconnect agent_connect logins.list");
});

test("theme previews match live windows and the choice survives reopening", async ({ page, context }) => {
  await page.goto("/");
  const [settings] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", { name: "Settings", exact: true }).click()]);
  await settings.getByRole("button", { name: "Appearance" }).click();
  const picker = settings.getByRole("group", { name: "Themes" });
  const choices = picker.getByRole("radio");
  await expect(choices).toHaveCount(6);
  await expect(settings.getByRole("region", { name: "App updates" })).toHaveCount(0);
  await expect(choices.first()).toBeChecked();
  const canvases = new Set<string>();
  for (const choice of await choices.all()) {
    const label = choice.locator("..");
    const preview = label.locator(".theme-preview");
    const canvas = await preview.evaluate(el => getComputedStyle(el).backgroundColor);
    canvases.add(canvas);
    await label.click();
    await expect(choice).toBeChecked();
    await expect(page.locator("html")).toHaveCSS("background-color", canvas);
    await expect(settings.locator("html")).toHaveCSS("background-color", canvas);
  }
  expect(canvases.size).toBe(6);
  await picker.getByText("Vanta", { exact: true }).click();
  const fresh = await context.newPage();
  await fresh.goto("/");
  await expect(fresh.locator("html")).toHaveAttribute("data-unimux-theme", "Vanta");
  const vanta = picker.locator('[data-unimux-theme="Vanta"]');
  await expect(fresh.locator("html")).toHaveCSS("background-color", await vanta.evaluate(el => getComputedStyle(el).backgroundColor));
  await settings.reload();
  await expect(picker.getByRole("radio", { name: "Vanta" })).toBeChecked();
});

test("Settings opens once, keeps its section, and lists the registered shortcuts", async ({ page, context }) => {
  await page.goto("/");
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  const [popup] = await Promise.all([page.waitForEvent("popup"), gear.click()]);
  await expect(popup.getByRole("navigation").getByRole("button").first()).toHaveText("General");
  await expect(popup.getByRole("heading", { name: "General" })).toBeVisible();
  await expect(popup.getByRole("button", { name: "Check for updates" })).toBeDisabled();
  await popup.getByRole("button", { name: "Shortcuts" }).click();
  for (const group of shortcutGroups) {
    const section = popup.locator("section.settings-section").filter({ has: popup.getByRole("heading", { name: group.label }) });
    for (const command of Object.values(group.commands)) {
      await expect(section.locator(".settings-row").filter({ has: popup.getByText(command.label, { exact: true }) }))
        .toContainText(bindingLabel(command.binding));
    }
  }
  await page.bringToFront();
  await gear.click();
  await expect(popup.getByRole("heading", { name: "Shortcuts", exact: true })).toBeVisible();
  expect(context.pages()).toHaveLength(2);
  const closed = popup.waitForEvent("close");
  await popup.keyboard.down("ControlOrMeta");
  await popup.keyboard.down("w");
  await closed;
  await page.bringToFront();
  const [reopened] = await Promise.all([page.waitForEvent("popup"), page.keyboard.press("ControlOrMeta+,")]);
  await expect(reopened.getByRole("heading", { name: "Shortcuts", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Agent" })).toHaveCount(1);
});

test("settings groups have only a bottom divider on each row", async ({ page }) => {
  await page.goto("/settings.html");
  for (const tab of ["General", "Shortcuts"]) {
    await page.getByRole("button", { name: tab, exact: true }).click();
    const section = page.getByRole("region", { name: tab, exact: true });
    await expect(section.locator(".settings-row").first()).toBeVisible();
    for (const group of await section.locator(".settings-list").all()) {
      await expect(group).toHaveCSS("border-width", "0px");
      for (const row of await group.locator(".settings-row").all()) {
        await expect(row).toHaveCSS("border-width", "0px 0px 1px");
      }
    }
  }
});

test("development builds show the disabled update action in General", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: {
      window: { getCurrentWindow: () => ({ label: "settings" }) },
      event: { listen: async () => () => {} },
      core: { invoke: async () => null },
    } });
  });
  await page.goto("/settings.html");
  const button = page.getByRole("region", { name: "General" }).getByRole("button", { name: "Check for updates" });
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
});

test("updates use the section layout and an explicit restart", async ({page}) => {
  await page.addInitScript(() => {
    let checks = 0;
    Object.assign(window, {__TAURI__: {
      window: {getCurrentWindow: () => ({label:"settings"})},
      event: {listen: async () => () => {}},
      core: {invoke: async (method:string, params?:{checkNow:boolean}) => {
        if (method === "desktop_update_status") {
          if (!params?.checkNow) throw new Error("Status unavailable");
          return {version:++checks === 1 ? null : "1.2.3"};
        }
        if (method === "desktop_restart_to_update") document.body.dataset.restarted = "yes";
      }},
    }});
  });
  await page.setViewportSize({width:420,height:320});
  await page.goto("/settings.html");
  const updates = page.getByRole("region",{name:"App updates"});
  await expect(updates.getByRole("alert")).toContainText("Status unavailable");
  await updates.getByRole("button",{name:"Check for updates"}).click();
  await expect(updates.getByRole("status")).toContainText("up to date");
  await updates.getByRole("button",{name:"Check for updates"}).click();
  await expect(updates.getByRole("status")).toHaveCount(0);
  await expect(updates).toContainText("Restarting ends active agent work");
  await expect(page.locator("body")).not.toHaveAttribute("data-restarted");
  expect(await updates.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
  await updates.getByRole("button",{name:"Restart to update"}).click();
  await expect(page.locator("body")).toHaveAttribute("data-restarted","yes");
});
