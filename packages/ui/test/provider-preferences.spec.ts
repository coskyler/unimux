import { expect, test } from "@playwright/test";
import type { ProviderModel } from "@unimux/daemon-protocol";

test("adapter preference scopes are independent of presentation and isolated by host and login", async ({ page }) => {
  await page.route("**/preferences.html", route => route.fulfill({ contentType: "text/html", body: "<title>Preferences</title>" }));
  await page.goto("/preferences.html");
  const result = await page.evaluate(async () => {
    const modulePath = "/src/providers/preferences.ts";
    const { optionsForDraft, optionsForModel, rememberModel, reusableOptions }: typeof import("../src/providers/preferences") = await import(modulePath);
    const toggle = { type: "toggle", defaultValue: false } as const;
    const a = {
      loginId: "studio", id: "a", name: "A", options: [
        { ...toggle, id: "tools", name: "Tools", role: "permissions" },
        { ...toggle, id: "notes", name: "Notes", preferenceScope: "login" },
        { ...toggle, id: "boost", name: "Boost", preferenceScope: "session" },
      ],
    } satisfies ProviderModel & { loginId: string };
    const b = { ...a, id: "b" };
    const selected = { tools: true, notes: true, boost: true };
    rememberModel("one", a, selected, selected);
    const draft = { loginId: "studio", model: "explicit", options: selected, optionsInherited: true };
    return {
      alias: optionsForDraft("one", { ...a, resolvedModel: "explicit" }, draft),
      replacement: optionsForDraft("one", a, { ...draft, options: { tools: false, notes: false } }),
      current: optionsForModel("one", a, a, selected),
      switched: optionsForModel("one", b, a, selected),
      resumed: optionsForModel("two", b, a, selected),
      restored: optionsForModel("one", a),
      otherModel: optionsForModel("one", b),
      otherHost: optionsForModel("two", a),
      otherLogin: optionsForModel("one", { ...a, loginId: "other" }, a, selected),
      inherited: reusableOptions(a, selected),
    };
  });
  const defaults = { tools: false, notes: false, boost: false };
  expect(result).toEqual({
    alias: { tools: true, notes: true, boost: false },
    replacement: { tools: true, notes: false, boost: false },
    current: { tools: true, notes: true, boost: true },
    switched: { tools: false, notes: true, boost: true },
    resumed: { tools: false, notes: true, boost: true },
    restored: { tools: true, notes: true, boost: false },
    otherModel: { ...defaults, notes: true },
    otherHost: defaults, otherLogin: defaults,
    inherited: { tools: true, notes: true },
  });
});
