import { test, expect } from "@playwright/test";
import { PROTOCOL_VERSION } from "@unimux/daemon-protocol";

test("no network before opt-in, private login handoff, approval, reconnect, theme and logout", async ({ page }) => {
  const calls: string[] = [];
  let state = "signIn";
  await page.exposeFunction("native", (command: string, params: { action: string; url?: string; version: number }) => {
    if (command === "open_link") { calls.push(params.url!); return; }
    expect(command).toBe("network");
    expect(params.version).toBe(PROTOCOL_VERSION);
    calls.push(params.action);
    if (params.action === "login") return "https://login.tailscale.com/a/private";
    if (params.action === "logout") state = "signIn";
    return { state, account: state === "connected" ? "user@example.org" : "", owner: "user:phone", peers: [] };
  });
  await page.addInitScript("window.__TAURI__ = {core:{invoke:window.native}}");
  await page.goto("/");
  const button = (name: string) => page.getByRole("button", { name, exact:true });
  await button("Settings").tap();
  const toggle = page.getByRole("switch", { name: /Use Tailscale/ });
  await expect(toggle).not.toBeChecked();
  await expect(button("Sign in")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Theme" }).selectOption("Grove");
  await expect(page.locator("html")).toHaveAttribute("data-unimux-theme", "Grove");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-unimux-theme", "Grove");
  await button("Settings").tap();
  expect(calls).toEqual([]);
  await toggle.tap();
  await button("Sign in").tap();
  await expect.poll(() => calls).toContain("https://login.tailscale.com/a/private");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("private");
  state = "approval";
  await expect(page.getByText(/approve this device/i)).toBeVisible();
  state = "connected";
  await expect(page.getByText("user@example.org")).toBeVisible();
  await toggle.tap();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => calls.at(-1)).toBe("stop");
  await toggle.tap();
  await button("Sign out").tap();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => calls.at(-1)).toBe("logout");
  await button("Done").tap();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a missing Keychain credential can be cleared explicitly without replacing it on startup", async ({ page }) => {
  const calls: string[] = [];
  await page.exposeFunction("native", (_command: string, { action }: { action: string }) => {
    calls.push(action);
    if (action === "start" && !calls.includes("logout")) throw new Error("Cannot unlock the Tailscale identity on this device.");
    return { state: "signIn", peers: [] };
  });
  await page.addInitScript("window.__TAURI__ = {core:{invoke:window.native}}");
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const toggle = page.getByRole("switch", { name: /Use Tailscale/ });
  await toggle.tap();
  await expect(page.getByRole("alert")).toContainText("Cannot unlock");
  expect(calls).toEqual(["start"]);
  const signOut = page.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  await signOut.tap();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => calls.at(-1)).toBe("logout");
  await toggle.tap();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
});

test("a short settings drag cancels, a downward swipe dismisses, and Done still works", async ({ page }) => {
  await page.goto("/");
  const open = page.getByRole("button", { name: "Settings", exact: true });
  await open.tap();
  const sheet = page.getByRole("dialog", { name: "Settings" });
  const title = sheet.getByRole("heading", { name: "Settings" });
  await expect(title).toBeFocused();
  const drag = (dy: number) => title.evaluate((el, distance) => {
    function touch(name: string, y: number) {
      const event = new Event(name, { bubbles: true });
      Object.defineProperty(event, "touches", { value: name === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
      el.dispatchEvent(event);
    }
    touch("touchstart", 290);
    touch("touchmove", 290 + distance);
    touch("touchend", 290 + distance);
  }, dy);
  await drag(15);
  await expect(sheet).toBeVisible();
  await drag(250);
  await expect(sheet).toHaveCount(0);
  await open.tap();
  await sheet.getByRole("button", { name: "Done" }).tap();
  await expect(sheet).toHaveCount(0);
});

test("blocked storage keeps Tailscale off and leaves the theme usable in memory", async ({ page }) => {
  const calls: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.exposeFunction("native", (name: string) => calls.push(name));
  await page.addInitScript(() => {
    Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, "native") } } });
    Storage.prototype.getItem = Storage.prototype.setItem = () => { throw new DOMException("No storage", "SecurityError"); };
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Set up Tailscale" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-unimux-theme", "Unimux");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await page.getByRole("combobox", { name: "Theme" }).selectOption("Grove");
  await expect(page.locator("html")).toHaveAttribute("data-unimux-theme", "Grove");
  expect(errors).toEqual([]);
  expect(calls).toEqual([]);
});

for (const action of ["stop", "logout"]) {
  test(`storage failure cannot prevent native Tailscale ${action}`, async ({ page }) => {
    const calls: string[] = [];
    await page.exposeFunction("native", (_command: string, params: { action: string }) => {
      calls.push(params.action);
      return { state: "connected", owner: "user:device", account: "user@example.org", peers: [] };
    });
    await page.addInitScript(() => {
      Object.assign(window, { __TAURI__: { core: { invoke: Reflect.get(window, "native") } } });
      localStorage.setItem("unimux.mobile.tailscale", "on");
      Storage.prototype.removeItem = Storage.prototype.setItem = () => { throw new DOMException("No storage", "QuotaExceededError"); };
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).tap();
    await expect(page.getByText("user@example.org")).toBeVisible();
    const toggle = page.getByRole("switch", { name: /Use Tailscale/ });
    await (action === "stop" ? toggle : page.getByRole("button", { name: "Sign out" })).tap();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(calls.at(-1)).toBe(action);
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole("alert")).toContainText(/reopen/);
    await page.getByRole("button", { name: "Done" }).tap();
    await expect(page.getByRole("button", { name: "Set up Tailscale" })).toBeVisible();
  });
}
