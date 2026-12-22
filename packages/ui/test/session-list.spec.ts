import { expect, test } from "@playwright/test";
import type { SessionListEntry } from "@unimux/daemon-protocol";
import { AgentClient } from "../src/agentClient/client";
import type { AgentTransport } from "../src/agentClient/transport";

function row(id: string): SessionListEntry {
  const at = "2026-03-01T09:00:00.000Z";
  return { id, loginId: "test", cwd: "/home", status: "idle", turnId: null, workState: "idle", unread: false,
    createdAt: at, updatedAt: at };
}

test("two lists share a watch and merge live rows over in-flight pages, including after reconnect", async () => {
  const watches: boolean[] = [];
  const pages: ((entries: SessionListEntry[]) => void)[] = [];
  let changed!: (entry: SessionListEntry) => void;
  const transport: AgentTransport = {
    async connect(receive) {
      changed = entry => receive(JSON.stringify({ jsonrpc: "2.0", method: "sessions.changed", params: entry }));
      return {
        close() {},
        async send(frame) {
          const { id, method, params } = JSON.parse(frame);
          const reply = (result: unknown) => receive(JSON.stringify({ jsonrpc: "2.0", id, result }));
          if (method === "sessions.list") return void pages.push(reply);
          if (method === "sessions.watch") watches.push(params.enabled);
          reply(null);
        },
      };
    },
    async homeDirectory() { return "/home"; },
    async chooseAttachments() { return []; }, async openExternalLink() {}, async openSignInPage() {},
  };
  const client = new AgentClient(transport);
  const release = client.retain();
  const list = client.sessionList;
  const stopFirst = list.subscribe(() => {});
  const stopSecond = list.subscribe(() => {});
  await expect.poll(() => pages.length).toBe(1);
  expect(watches).toEqual([true]);
  pages.shift()!(Array.from({ length: 100 }, (_, i) => row(String(i))));
  await expect.poll(() => pages.length).toBe(1);
  const update = { ...row("old"), unread: true, updatedAt: "2026-03-02T09:00:00.000Z" };
  changed(update);
  pages.shift()!([row("old")]);
  await list.refresh();
  expect(list.getSnapshot().sessions).toHaveLength(101);
  expect(list.getSnapshot().sessions?.[0]).toEqual(update);
  stopFirst();
  expect(watches).toEqual([true]);

  const oldRefresh = list.refresh();
  const stale = pages.shift()!;
  client.setUnavailable("asleep");
  client.setUnavailable();
  await expect.poll(() => pages.length).toBe(1);
  expect(watches).toEqual([true, true]);
  pages.shift()!([row("current")]);
  await list.refresh();
  stale([row("stale")]);
  await oldRefresh;
  expect(list.getSnapshot()).toEqual({ sessions: [row("current")] });
  stopSecond();
  expect(watches).toEqual([true, true, false]);
  expect(list.getSnapshot().sessions).toBeUndefined();
  release();
});
