import { expect, test } from "@playwright/test";
import { LOCAL_HOST, PROTOCOL_VERSION, type HostCatalog } from "@unimux/daemon-protocol";
import { HostRegistry } from "../src/agentClient/hosts";
import type { AgentTransport } from "../src/agentClient/transport";

const id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

function fixture() {
  const connected: string[] = [];
  const closed: string[] = [];
  const calls: { host: string; method: string }[] = [];
  const local = { id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb", name: "Laptop", homeDirectory: "/home", version: PROTOCOL_VERSION };
  const peer = { ...local, id, name: "Server", online: true, homeDirectory: "/server" };
  let snapshot: HostCatalog = { local, available: true, enabled: true, sharing: true, listening: true, peers: [peer] };
  let notify = () => {};
  let delay: Promise<void> | undefined;
  const transport: AgentTransport = {
    async connect(receive, _, host = LOCAL_HOST) {
      connected.push(host);
      if (host === LOCAL_HOST) notify = () => receive(JSON.stringify({ jsonrpc: "2.0", method: "hosts.changed", params: {} }));
      return {
        close() { closed.push(host); },
        async send(frame) {
          const { id, method, params } = JSON.parse(frame);
          calls.push({ host, method });
          if (method === "hosts.update") snapshot = { ...snapshot, ...params };
          const result = method === "git.export" ? { ticket: "bbbbaaaa-bbbb-4bbb-bbbb-bbbbbbbbbbbb" } : method.startsWith("hosts.") ? snapshot : [{ id: "same", name: host }];
          if (method === "hosts.refresh") await delay;
          receive(JSON.stringify({ jsonrpc: "2.0", id, result }));
        },
      };
    },
    async homeDirectory() { return "/home"; }, async chooseAttachments() { return []; },
    async openExternalLink() {}, async openSignInPage() {},
  };
  const hosts = new HostRegistry(transport, "/home");
  const stop = hosts.start();
  return {
    hosts, connected, closed, calls, stop,
    delay(value: Promise<void>) { delay = value; },
    change(update: Partial<typeof peer> | null) {
      snapshot = { ...snapshot, peers: update ? [{ ...peer, ...update }] : [] };
      notify();
    },
  };
}

test("one client per host isolates demand, restrictions and identical login IDs", async () => {
  const { hosts, connected, closed, calls, stop, change } = fixture();
  const client = hosts.client(id);
  expect(hosts.client(LOCAL_HOST)).toBe(hosts.local);
  expect(hosts.client(id)).toBe(client);
  const a = client.retain(), b = client.retain();
  try {
    await expect.poll(() => client.getConnection().phase).toBe("ready");
    expect(connected).toEqual([LOCAL_HOST, id]);
    expect((await client.request("logins.list", {}))[0]?.name).toBe(id);
    expect((await hosts.local.request("logins.list", {}))[0]?.name).toBe(LOCAL_HOST);
    await hosts.setSharing(false);
    expect(hosts.getSnapshot().catalog?.sharing).toBe(false);
    expect(client.getConnection().phase).toBe("ready");
    change({ version: PROTOCOL_VERSION - 1 });
    await expect.poll(() => client.getConnection().error).toMatch(/version/i);
    expect(closed).toEqual([id]);
    change(null);
    await expect.poll(() => client.getConnection().error).toMatch(/offline/i);
    await expect(client.request("sessions.list", {})).rejects.toThrow(/disconnected/);
    change({ name: "New name" });
    await expect.poll(() => client.getConnection().phase).toBe("ready");
    expect(connected).toEqual([LOCAL_HOST, id, id]);
    expect(hosts.client(id)).toBe(client);
    expect(calls.filter(call => call.method.startsWith("hosts.")).every(call => call.host === LOCAL_HOST)).toBe(true);
  } finally { a(); b(); stop(); }
  await expect.poll(() => closed).toHaveLength(3);
});

test("late host replies cannot resurrect a removed peer or trigger an unused connection", async () => {
  const { hosts, stop, connected, change, delay } = fixture();
  const pending = Promise.withResolvers<void>();
  try {
    await expect.poll(() => hosts.getSnapshot().catalog?.peers.length).toBe(1);
    delay(pending.promise);
    const refresh = hosts.refresh();
    change(null);
    await expect.poll(() => hosts.getSnapshot().catalog?.peers.length).toBe(0);
    pending.resolve();
    await refresh;
    expect(hosts.getSnapshot().catalog?.peers).toEqual([]);
    expect(connected).toEqual([LOCAL_HOST]);
  } finally { pending.resolve(); stop(); }
});

test("desktop registration follows active channels without creating or retaining remote demand", async () => {
  const { hosts, connected, closed, calls, stop } = fixture();
  const unbind = hosts.serveDesktop(async () => ({ workspaces: [] }));
  try {
    const client = hosts.client(id);
    await expect.poll(() => hosts.getSnapshot().catalog?.peers.length).toBe(1);
    expect(connected).toEqual([LOCAL_HOST]);
    const release = client.retain();
    await expect.poll(() => calls.filter(c => c.method === "desktop.host").map(c => c.host)).toEqual([LOCAL_HOST, id]);
    release();
    await expect.poll(() => closed).toEqual([id]);
  } finally { unbind(); stop(); }
});

test("external opens always run on the desktop, including a remote comparison", async () => {
  const { hosts, stop, calls } = fixture();
  const client = hosts.client(id);
  const release = client.retain();
  try {
    await expect.poll(() => client.getConnection().phase).toBe("ready");
    const file = { handle: "view", path: "book.pdf", side: "from" as const };
    await hosts.openSource(LOCAL_HOST, file);
    await hosts.openSource(id, file);
    expect(calls.filter(c => c.method.startsWith("git."))).toEqual([
      { host: LOCAL_HOST, method: "git.external" },
      { host: id, method: "git.export" },
      { host: LOCAL_HOST, method: "git.external" },
    ]);
  } finally { release(); stop(); }
});
