import { expect, test } from "@playwright/test";
import { isMac } from "../src/keyboard";
import bindings from "../src/shortcuts/bindings.json" with { type: "json" };
import { matchesShortcut } from "../src/shortcuts/commands";

test("workspace creation shortcuts distinguish the shift modifier", () => {
  const event = (shiftKey: boolean, altKey = false) => ({code:"KeyN",key:"n",metaKey:isMac,ctrlKey:!isMac,shiftKey,altKey,getModifierState:(): boolean => false});
  expect(matchesShortcut(event(false),bindings.newWorkspace.binding)).toBe(true);
  expect(matchesShortcut(event(true),bindings.newWorkspace.binding)).toBe(false);
  expect(matchesShortcut(event(true),bindings.newWindow.binding)).toBe(true);
  expect(matchesShortcut(event(false),bindings.newWindow.binding)).toBe(false);
  expect(matchesShortcut(event(true,true),bindings.newWindow.binding)).toBe(false);
});
