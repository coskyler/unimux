import { expect, test } from "@playwright/test";
import { bindingLabel } from "../src/shortcuts/commands";
import { shortcutGroups } from "../src/shortcuts/catalog";

test("Settings opens once, keeps its section, and lists the registered shortcuts", async ({ page, context }) => {
  await page.goto("/");
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  const [popup] = await Promise.all([page.waitForEvent("popup"), gear.click()]);
  await expect(popup.getByRole("heading", { name: "Appearance" })).toBeVisible();
  await popup.getByRole("button", { name: "Shortcuts" }).click();
  for (const group of shortcutGroups) {
    const section = popup.locator("section.settings-shortcuts").filter({ has: popup.getByRole("heading", { name: group.label }) });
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
