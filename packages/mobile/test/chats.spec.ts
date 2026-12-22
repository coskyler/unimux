import { expect, type Page } from "@playwright/test";
import { test } from "./hosts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const capture = async (page: Page, name: string) => {
  if (!process.env.UNIMUX_VISUAL_AUDIT_DIR) return;
  await page.locator(".chat-page").evaluateAll(pages => Promise.allSettled(
    pages.flatMap(el => el.getAnimations().map(a => a.finished.then(() => null))),
  ));
  await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/" + name + ".png" });
};
const message = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });

test("create on a selected host with its folder and model, then return to its chat list", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await button(page, "New chat").tap();
  await expect(button(page, "Model: Studio One")).toBeVisible();
  await capture(page, "new-chat");
  await button(page, "Model: Studio One").tap();
  await page.getByRole("menuitemradio", { name: /Studio Two/ }).tap();
  await button(page, "Folder: ~").tap();
  await expect(page.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  await capture(page, "folder");
  await page.getByRole("menuitem", { name: "checkout" }).tap();
  await page.getByRole("menuitem", { name: "Select folder" }).tap();
  await expect(button(page, "Folder: checkout")).toBeVisible();
  await message(page).fill("A short question");
  await button(page, "Send").tap();
  await expect(page.getByText("Studio received A short question")).toBeVisible();
  await capture(page, "reply");
  expect(await hosts.studio.rpc("sessions.list")).toMatchObject([{ cwd: expect.stringContaining("checkout"), model: "Two" }]);
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  await button(page, "Back to chats").tap();
  await page.getByRole("listitem").filter({ hasText: "checkout" }).getByRole("button").tap();
  await expect(page.getByText("Studio received A short question")).toBeVisible();
  await button(page, "Back to chats").tap();
  await button(page, "Host: studio").tap();
  await page.getByRole("menuitemradio", { name: "laptop" }).tap();
  await expect(page.getByText("No chats yet")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(0);
});

test("keep a draft and its files on the selected host across reload, loss and recovery", async ({ page, hosts }) => {
  await page.goto("/");
  await button(page, "New chat").tap();
  await message(page).fill("read memo");
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await expect(message(page)).toHaveValue("read memo");
  await expect(button(page, "Model: Studio One")).toBeVisible();
  const picking = page.waitForEvent("filechooser");
  await button(page, "Attach files").tap();
  const picker = await picking;
  expect(picker.isMultiple()).toBeTruthy();
  await picker.setFiles({ name: "memo.txt", mimeType: "text/plain", buffer: Buffer.from("private bytes") });
  await expect(page.getByText("memo.txt", { exact: true }).first()).toBeVisible();
  await expect(button(page, "Host: studio")).toBeDisabled();
  await page.reload();
  await expect(message(page)).toHaveValue("read memo");
  await button(page, "Send").tap();
  const reply = page.getByText("Studio received read memo private bytes");
  await expect(reply).toBeVisible();
  await hosts.studio.rpc("hosts.update", { sharing: false });
  await hosts.read("refresh");
  await expect(page.getByRole("region", { name: "Agent" }).getByText(/Host is offline/)).toBeVisible({ timeout: 10_000 });
  await expect(reply).toBeVisible();
  await message(page).fill("wait for host");
  await expect(button(page, "Send")).toBeDisabled();
  await page.reload();
  await expect(message(page)).toHaveValue("wait for host");
  await hosts.studio.rpc("hosts.update", { sharing: true });
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(reply).toBeVisible({ timeout: 10_000 });
  await button(page, "Send").tap();
  await expect(page.getByText("Studio received wait for host")).toBeVisible();
  expect(await hosts.laptop.rpc("sessions.list")).toEqual([]);
  expect(await hosts.studio.rpc("sessions.list")).toHaveLength(1);
});

test("resume a desktop chat, resolve a request, search and keep drafts separate across identical IDs", async ({ page, hosts }) => {
  for (const host of [hosts.laptop, hosts.studio]) {
    await host.rpc("session.create", { sessionId: "same", loginId: "codex", cwd: host.home });
    await host.rpc("session.send", { sessionId: "same", clientMessageId: "one", text: "confirm" });
  }
  await page.goto("/");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(button(page, "Allow on Laptop")).toBeVisible();
  await capture(page, "approve");
  await button(page, "Allow on Laptop").tap();
  await expect(page.getByText("Laptop received confirm")).toBeVisible();
  await message(page).fill("only laptop");
  await button(page, "Back to chats").tap();
  const search = page.getByRole("searchbox", { name: "Search chats" });
  await expect(search).toBeVisible();
  await capture(page, "list");
  await search.fill("nothing visible");
  await expect(page.getByText("No matching chats")).toBeVisible();
  await search.fill("laptop");
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(message(page)).toHaveValue("only laptop");
  await button(page, "Back to chats").tap();
  await button(page, "Host: laptop").tap();
  await page.getByRole("menuitemradio", { name: "studio" }).tap();
  await page.getByRole("listitem").getByRole("button").tap();
  await expect(message(page)).toHaveValue("");
  await expect(button(page, "Allow on Studio")).toBeVisible();
  await expect(page.getByText("Laptop received confirm")).toHaveCount(0);
});
