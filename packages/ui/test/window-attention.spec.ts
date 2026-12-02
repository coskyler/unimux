import { expect, test } from "@playwright/test";
import { WindowAttention } from "../src/windows/attention";
import { createWindowRegistry, defineWindow, isObject } from "../src/windows/registry";

test("window attention is independent of window kind, uses stable sources, and ignores retired notifications", () => {
  const events: { key: string; notify: () => void; released: boolean }[] = [];
  const kind = defineWindow<{ source: string; draft: string }>({
    kind: "fixture-attention", title: "Fixture", version: 1,
    Component: () => null,
    readState: value => isObject(value) && typeof value.source === "string" && typeof value.draft === "string"
      ? { source: value.source, draft: value.draft } : undefined,
    attention: state => ({
      key: state.source,
      subscribe(notify) {
        const event = { key: state.source, notify, released: false };
        events.push(event);
        return () => { event.released = true; };
      },
    }),
  });
  const registry = createWindowRegistry(kind);
  const attention = new WindowAttention();

  attention.reconcile("workspace", { a: kind.create({ source: "one", draft: "" }) }, registry);
  attention.reconcile("workspace", { a: kind.create({ source: "one", draft: "edit" }) }, registry);
  expect(events).toHaveLength(1);
  attention.focus("a", true);
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ unread: false });
  attention.focus("a", false);
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ unread: true });
  attention.focus("a", true);
  const first = attention.get("a").flash!;
  expect(first).toBeGreaterThan(0);
  attention.finishFlash("a", first);
  expect(attention.get("a")).toEqual({ unread: false });

  attention.focus("a", false);
  events[0]!.notify();
  attention.reconcile("workspace", { a: kind.create({ source: "two", draft: "" }) }, registry);
  expect(events[0]!.released).toBe(true);
  expect(attention.get("a")).toEqual({ unread: false });
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ unread: false });
  events[1]!.notify();
  attention.focus("a", true);
  const second = attention.get("a").flash!;
  expect(second).toBeGreaterThan(first);
  attention.finishFlash("a", first);
  expect(attention.get("a").flash).toBe(second);
  attention.retainWorkspaces(new Set());
  expect(events[1]!.released).toBe(true);
  expect(attention.get("a")).toEqual({ unread: false });
});


test("independent attention lifetimes coalesce, withdraw safely, and acknowledge without aborting requests", () => {
  const kind = defineWindow<{ text: string }>({
    kind: "plain", title: "Plain", version: 1, Component: () => null,
    readState: value => isObject(value) && typeof value.text === "string" ? { text: value.text } : undefined,
  });
  const attention = new WindowAttention();
  attention.reconcile("workspace", { a: kind.create({ text: "" }) }, createWindowRegistry(kind));
  const first = new AbortController(), second = new AbortController();
  attention.requestAttention("a", first.signal);
  attention.requestAttention("a", first.signal);
  attention.requestAttention("a", second.signal);
  first.abort();
  expect(attention.get("a")).toEqual({ unread: true });
  second.abort();
  expect(attention.get("a")).toEqual({ unread: false });

  const pending = new AbortController();
  attention.requestAttention("a", pending.signal);
  attention.requestAttention("a");
  pending.abort();
  expect(attention.get("a")).toEqual({ unread: true });
  const later = new AbortController();
  attention.requestAttention("a", later.signal);
  attention.focus("a", true);
  const flash = attention.get("a").flash!;
  expect(later.signal.aborted).toBe(false);
  later.abort();
  expect(attention.get("a")).toEqual({ unread: false, flash });
  attention.finishFlash("a", flash);
  attention.requestAttention("a");
  expect(attention.get("a")).toEqual({ unread: false });
  attention.requestAttention("missing");
  expect(attention.get("missing")).toEqual({ unread: false });
});
