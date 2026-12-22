import { expect, test } from "@playwright/test";

test("a chat can restore its own draft and receipt without loading desktop workspace code", async ({ page }) => {
  const loaded: string[] = [];
  page.on("request", req => loaded.push(new URL(req.url()).pathname));
  await page.route("**/src/main.tsx*", route => route.fulfill({ contentType: "application/javascript", body: "" }));
  await page.goto("/");
  const saved = await page.evaluate(async () => {
    const path = "/src/chat.ts";
    const { readAgentState }: typeof import("../src/chat") = await import(path);
    const pending = { text: "original", clientMessageId: "once" };
    return [
      readAgentState({ mode: "session", sessionId: "s", draft: "later", pending }),
      readAgentState({ mode: "setup", cwd: "/project", draft: "hi", hostId: "ignored" }),
      readAgentState({ mode: "session", sessionId: "s", pending: { text: "bad" } }) ?? null,
    ];
  });
  expect(saved).toEqual([
    { mode: "session", sessionId: "s", draft: "later", pending: { text: "original", clientMessageId: "once" } },
    { mode: "setup", cwd: "/project", draft: "hi" },
    null,
  ]);
  expect(loaded.filter(path => /dockview|WorkspaceBoard|AgentWindow|workspaceHost/.test(path))).toEqual([]);
});
