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
  const toggle = page.getByRole("checkbox", { name: /Use Tailscale/ });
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
