import { expect, test } from "@playwright/test";
import { AgentClient } from "../src/agentClient/client";
import { fromSnapshot } from "../src/agentClient/session";
import { agentAttention } from "../src/windows/agent/attention";
import { WindowAttention } from "../src/windows/attention";
import type { NoticeRecord, NoticeTransport } from "../src/windows/attentionLedger";
import { createWindowRegistry, defineWindow, isObject } from "../src/windows/registry";

test("uncheckpointed streaming events cannot suppress requests or completions after restart", () => {
  const client = new AgentClient(undefined);
  const at = "2026-01-01T00:00:00Z";
  let data = fromSnapshot({
    workState: "working",
    session: { id: "s", cwd: "/", loginId: "codex", status: "running", turnId: "b", createdAt: at, updatedAt: at },
    latestFinishedTurn: { turnId: "a", outcome: "completed", sequence: 1 },
    sequence: 103, historyBefore: null, timeline: [], pendingRequests: [],
  });
  let update!: () => void;
  client.follow = (_, listener) => { update = listener; return () => {}; };
  client.getSession = () => ({ phase: "ready", data });
  const kind = defineWindow({
    kind: "agent", title: "Agent", version: 1, Component: () => null, readState: () => ({}),
    attention: () => agentAttention(client, "s"),
  });
  const attention = new WindowAttention(() => undefined);
  attention.reconcile("workspace", { tab: kind.create({}) }, createWindowRegistry(kind));
  expect(attention.workspaceCount("workspace")).toBe(0);
  data = { ...data, sequence: 3, pending: [] };
  update();
  expect(attention.workspaceCount("workspace")).toBe(0);
  data = { ...data, sequence: 5, pending: [{
    id: "new", kind: "approval", turnId: "b", title: "Approve?",
    choices: [{ id: "deny", label: "Deny", effect: "deny" }],
  }] };
  update();
  expect(attention.workspaceCount("workspace")).toBe(1);
  data = { ...data, sequence: 6, pending: [] };
  update();
  expect(attention.workspaceCount("workspace")).toBe(0);
  data = { ...data, sequence: 7, latestFinishedTurn: { turnId: "b", outcome: "completed", sequence: 7 } };
  update();
  expect(attention.workspaceCount("workspace")).toBe(1);
  attention.dispose();
});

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
        let sequence = 0;
        notify({ sequence, active: [] });
        const event = { key: state.source, notify: () => {
          sequence++;
          notify({ sequence, latestNotice: sequence, active: [] });
        }, released: false };
        events.push(event);
        return () => { event.released = true; };
      },
    }),
  });
  const registry = createWindowRegistry(kind);
  let active: string | undefined;
  const attention = new WindowAttention(() => active);

  attention.reconcile("workspace", { a: kind.create({ source: "one", draft: "" }) }, registry);
  attention.reconcile("workspace", { a: kind.create({ source: "one", draft: "edit" }) }, registry);
  expect(events).toHaveLength(1);
  active = "a";
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ count: 0 });
  active = undefined;
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ count: 1 });
  active = "a";
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ count: 1 });
  attention.acknowledge("a");
  const first = attention.get("a").flash!;
  expect(first).toBeGreaterThan(0);
  attention.finishFlash("a", first);
  expect(attention.get("a")).toEqual({ count: 0 });

  active = undefined;
  events[0]!.notify();
  attention.reconcile("workspace", { a: kind.create({ source: "two", draft: "" }) }, registry);
  expect(events[0]!.released).toBe(true);
  expect(attention.get("a")).toEqual({ count: 0 });
  events[0]!.notify();
  expect(attention.get("a")).toEqual({ count: 0 });
  events[1]!.notify();
  active = "a";
  attention.acknowledge("a");
  const second = attention.get("a").flash!;
  expect(second).toBeGreaterThan(first);
  attention.finishFlash("a", first);
  expect(attention.get("a").flash).toBe(second);
  attention.retainWorkspaces(new Set());
  expect(events[1]!.released).toBe(true);
  expect(attention.get("a")).toEqual({ count: 0 });
});


test("mirrored tabs share source notices within one workspace and retain independent manual requests", () => {
  const listeners = new Set<(facts: import("../src/windows/attention").AttentionFacts) => void>();
  const kind = defineWindow({
    kind: "shared", title: "Shared", version: 1, Component: () => null, readState: () => ({}),
    attention: () => ({ key: "shared:1", subscribe(notify) {
      listeners.add(notify);
      notify({sequence:1, active:[]});
      return () => listeners.delete(notify);
    } }),
  });
  let focused: string | undefined = "a";
  const attention = new WindowAttention(() => focused);
  const registry = createWindowRegistry(kind);
  attention.reconcile("one", {a:kind.create({}), b:kind.create({})}, registry);
  attention.reconcile("two", {c:kind.create({})}, registry);
  for (const notify of listeners) notify({sequence:2, active:[], latestNotice:2});
  expect(attention.workspaceCount("one")).toBe(0);
  expect(attention.workspaceCount("two")).toBe(1);
  focused = undefined;
  for (const notify of listeners) notify({sequence:3, active:["question"], latestNotice:3});
  expect(attention.workspaceCount("one")).toBe(2);
  attention.requestAttention("b", new AbortController().signal);
  expect(attention.workspaceCount("one")).toBe(3);
  attention.acknowledge("a");
  expect(attention.get("b").count).toBe(1);
  expect(attention.workspaceCount("one")).toBe(1);
  expect(attention.workspaceCount("two")).toBe(2);
  attention.dispose();
});

test("independent attention lifetimes coalesce, withdraw safely, and acknowledge without aborting requests", () => {
  const kind = defineWindow<{ text: string }>({
    kind: "plain", title: "Plain", version: 1, Component: () => null,
    readState: value => isObject(value) && typeof value.text === "string" ? { text: value.text } : undefined,
  });
  let active: string | undefined;
  const attention = new WindowAttention(() => active);
  attention.reconcile("workspace", { a: kind.create({ text: "" }) }, createWindowRegistry(kind));
  const first = new AbortController(), second = new AbortController();
  attention.requestAttention("a", first.signal);
  attention.requestAttention("a", first.signal);
  attention.requestAttention("a", second.signal);
  expect(attention.get("a").count).toBe(2);
  expect(attention.workspaceCount("workspace")).toBe(2);
  first.abort();
  expect(attention.get("a")).toEqual({ count: 1 });
  second.abort();
  expect(attention.get("a")).toEqual({ count: 0 });

  const pending = new AbortController();
  attention.requestAttention("a", pending.signal);
  attention.requestAttention("a");
  pending.abort();
  expect(attention.get("a")).toEqual({ count: 1 });
  const later = new AbortController();
  attention.requestAttention("a", later.signal);
  active = "a";
  attention.acknowledge("a");
  const flash = attention.get("a").flash!;
  expect(later.signal.aborted).toBe(false);
  later.abort();
  expect(attention.get("a")).toEqual({ count: 0, flash });
  attention.finishFlash("a", flash);
  attention.requestAttention("a");
  expect(attention.get("a")).toEqual({ count: 0 });
  attention.requestAttention("missing");
  expect(attention.get("missing")).toEqual({ count: 0 });
});

test("native windows share counts, transfer unread conditions, and preserve acknowledgment across owners", async () => {
  type Record = import("../src/windows/attentionLedger").NoticeRecord;
  type Transport = import("../src/windows/attentionLedger").NoticeTransport;
  const records = new Map<string, Record>();
  const listeners = new Set<(record: Record) => void>();
  const transport: Transport = {
    snapshot: async () => [...records.values()],
    listen: async listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async write(id, revision, state) {
      // Deliver the event before the invoke response, as the desktop host can.
      await Promise.resolve();
      const old = records.get(id) ?? { id, revision: 0, state: null };
      if (revision !== old.revision) return { ...old, outcome: "conflict" };
      const record = { id, revision: revision + 1, state };
      records.set(id, record);
      for (const listener of listeners) listener(record);
      return { ...record, outcome: "saved" };
    },
  };
  const source = new WindowAttention(() => undefined, transport);
  const target = new WindowAttention(() => undefined, transport);
  const kind = defineWindow({
    kind: "task", title: "Task", version: 1, Component: () => null, readState: () => ({}),
    attention: () => ({ key: "task:1", subscribe(notify) {
      notify({ sequence: 5, active: ["question"] });
      return () => {};
    } }),
  });
  const registry = createWindowRegistry(kind);
  const tabs = { tab: kind.create({}) };
  const membership = (workspace: string) => {
    for (const ui of [source, target]) ui.setMembership(new Map([["tab", workspace]]));
  };
  try {
    membership("original");
    source.reconcile("original", tabs, registry);
    source.start();
    target.start();
    await expect.poll(() => target.workspaceCount("original")).toBe(1);
    const lifetime = new AbortController();
    source.requestAttention("tab", lifetime.signal);
    target.requestAttention("tab");
    await expect.poll(() => source.workspaceCount("original")).toBe(3);
    await expect.poll(() => target.workspaceCount("original")).toBe(3);

    membership("destination");
    source.retainWorkspaces(new Set());
    target.reconcile("destination", tabs, registry);
    lifetime.abort();
    await expect.poll(() => target.workspaceCount("destination")).toBe(2);
    expect(source.workspaceCount("original")).toBe(0);
    target.acknowledge("tab");
    await expect.poll(() => source.workspaceCount("destination")).toBe(0);

    target.retainWorkspaces(new Set());
    membership("original");
    source.reconcile("original", tabs, registry);
    expect(source.get("tab").count).toBe(0);
  } finally { source.dispose(); target.dispose(); }
});

test("a pane click during startup acknowledges only the completion present at the click", async () => {
  const initial = { id: "tab", revision: 1, state: { workspaceId: "ws", unread: ["notice:session:1"] } };
  let stored: NoticeRecord = initial;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const transport: NoticeTransport = {
    listen: async () => () => {},
    snapshot: async () => { await gate; return [initial]; },
    async write(id, revision, state) {
      if (revision !== stored.revision) return { ...stored, outcome: "conflict" };
      stored = { id, revision: revision + 1, state };
      return { ...stored, outcome: "saved" };
    },
  };
  for (const newer of [false, true]) {
    stored = initial;
    const ui = new WindowAttention(() => undefined, transport, undefined, [initial]);
    ui.start();
    ui.acknowledge("tab");
    expect(ui.workspaceCount("ws")).toBe(0);
    ui.finishFlash("tab");
    expect(ui.get("tab").count).toBe(0);
    expect(ui.workspaceCount("ws")).toBe(0);
    if (newer) stored = { ...initial, revision: 2, state: { ...initial.state, unread: ["notice:session:2"] } };
    resume();
    expect(await ui.settle()).toBe(true);
    expect(stored.state?.unread).toEqual(newer ? ["notice:session:2"] : []);
    ui.dispose();
  }
});

test("rebinding workspace observers keeps pending acknowledgments and ignores late subscriptions", async () => {
  const initial = { id: "tab", revision: 1, state: { workspaceId: "ws", unread: ["notice:1"] } };
  let stored: NoticeRecord = initial;
  const listeners = new Set<(record: NoticeRecord) => void>();
  const gate = Promise.withResolvers<void>();
  let subscriptions = 0;
  const transport: NoticeTransport = {
    async listen(listener) {
      if (++subscriptions === 1) await gate.promise;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async snapshot() { return [stored]; },
    async write(id, revision, state) {
      stored = { id, revision: revision + 1, state };
      return { ...stored, outcome: "saved" };
    },
  };
  const ui = new WindowAttention(() => undefined, transport, undefined, [initial]);
  ui.start();
  ui.acknowledge("tab");
  ui.dispose();
  ui.start();
  gate.resolve();
  expect(await ui.settle()).toBe(true);
  expect(stored.state?.unread).toEqual([]);
  expect(listeners.size).toBe(1);
  ui.dispose();
  expect(listeners.size).toBe(0);

  ui.start();
  await expect.poll(() => listeners.size).toBe(1);
  for (const notify of listeners) notify({ ...initial, revision: 3 });
  await expect.poll(() => ui.get("tab").count).toBe(1);
  ui.acknowledge("tab");
  expect(await ui.settle()).toBe(true);
  expect(stored.revision).toBe(4);
  ui.dispose();
});
