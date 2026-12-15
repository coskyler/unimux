import { expect, test } from "@playwright/test";
import { searchPopupItems } from "../src/design/popupSearch";

test("popup search combines model and provider terms and keeps version digits together", () => {
  const astra = { id: "a", name: "GPT Astra-6.3", group: "Codex" };
  const items = [astra, { id: "b", name: "GPT Astra-6.2.3", group: "Other" }];
  for (const query of ["63", "astra63", "gpt 63", "63 ASTRA", "codex 63", "gpt63"]) {
    expect(searchPopupItems(items, query), query).toEqual([astra]);
  }
  expect(searchPopupItems(items, "gpa")).toEqual(items);
  expect(searchPopupItems(items, "other 63")).toEqual([]);
  expect(searchPopupItems(items, "  ")).toBe(items);
  expect(searchPopupItems(items, ".")).toEqual(items);
  expect(searchPopupItems(items, "_")).toEqual([]);
});

test("popup search ranks literal, compact, multi-word and fuzzy matches with stable ties", () => {
  const names = ["Group tools", "To go", "Go-to", "A go to", "Go to file", "Go to", "B go to"];
  const matches = searchPopupItems(names.map(name => ({ id: name, name })), "go to");
  expect(matches.map(item => item.name)).toEqual([
    "Go to", "Go to file", "A go to", "B go to", "Go-to", "To go", "Group tools",
  ]);
});

test("popup search orders logins by best match and keeps identically named groups distinct", () => {
  const items = [
    { id: "a", groupId: "one", group: "Codex", name: "GPT Astra" },
    { id: "b", groupId: "two", group: "Codex", name: "Astra mini" },
    { id: "c", groupId: "two", group: "Codex", name: "Astra" },
    { id: "d", groupId: "two", group: "Codex", name: "A-s-t-r-a" },
  ];
  expect(searchPopupItems(items, "astra").map(item => item.id)).toEqual(["c", "b", "d", "a"]);
});
