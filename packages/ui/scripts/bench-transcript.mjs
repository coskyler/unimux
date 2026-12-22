// Run from the repository root after building the daemon and UI.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, webkit, expect } from "@playwright/test";
import { preview } from "vite";
import { startDaemon } from "../../daemon/dist/src/daemon.js";
import { SessionStore } from "../../daemon/dist/src/services/agent/sessions/store.js";
import { connect } from "../../daemon/dist/test/client.js";

const sizes = [100_000, 1_000_000];
const dir = await mkdtemp(join(tmpdir(), "unimux-transcript-"));
const dbPath = join(dir, "sessions.sqlite");
const now = new Date().toISOString();
const provider = {
  id: "codex",
  name: "Codex",
  capabilities: { steer: false, attachments: { nativeMimeTypes: [], fileReferences: true } },
  async probe() {
    return { available: true };
  },
  async details() {
    return { models: [{ id: "bench", name: "Benchmark", isDefault: true, options: [] }] };
  },
  async open() {
    return {
      closed: false,
      async close() {
        this.closed = true;
      },
      async interrupt() {},
      async run(_, turn) {
        for (let i = 0; i < 220; i++) {
          const itemId = "step-" + i;
          turn.update({ type: "message.delta", itemId, delta: "Completed step " + i });
          turn.update({ type: "message.completed", itemId });
          if (i % 10 === 0) await delay(5);
        }
        for (let i = 0; i < 32; i++) {
          turn.update({ type: "message.delta", itemId: "reply", delta: " token" });
          await delay(10);
        }
        turn.update({ type: "message.completed", itemId: "reply" });
        return { outcome: "completed" };
      },
    };
  },
};

async function seed() {
  const store = new SessionStore(dbPath);
  for (const engine of ["chromium", "webkit"])
    for (const size of sizes) {
      const cwd = join(dir, engine + "-" + size);
      await mkdir(cwd);
      store.create({
        id: engine + "-" + size,
        cwd,
        loginId: "codex",
        model: "bench",
        status: "idle",
        turnId: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  store.close();
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO conversation_items SELECT ?, 'row:'||n,n,n,json_object(
        'id','row:'||n,'revision',n,'sequence',n,'type',CASE n%2 WHEN 1 THEN 'message.user' ELSE 'message.assistant' END,
        'sessionId',?,'turnId','turn:'||((n+1)/2),'itemId','reply:'||n,'at',?,
        'text',CASE n%2 WHEN 1 THEN 'Review change '||n ELSE 'Result '||n||char(10,10)||'- Checked the result.'||char(10)||'- All checks passed.' END)
      FROM seq`);
    for (const engine of ["chromium", "webkit"])
      for (const size of sizes) {
        const id = engine + "-" + size;
        insert.run(size, id, id, now);
        db.prepare("UPDATE sessions SET sequence=? WHERE id=?").run(size, id);
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM conversation_items WHERE session_id=?").get(id).n,
          size,
        );
      }
  } finally {
    db.close();
  }
}

function installBridge({ discovery, dir }) {
  let ws;
  window.benchHistory = [];
  localStorage.setItem("unimux.workspaces.v3", JSON.stringify({shell:{activeId:"bench",sidebarVisible:true,workspaces:[{id:"bench",name:"Benchmark"}]},boards:{}}));
  window.__TAURI__ = {
    window: { getCurrentWindow: () => undefined },
    core: {
      Channel: class {
        constructor(receive) {
          this.receive = receive;
        }
      },
      async invoke(cmd, args) {
        if (cmd === "agent_home_directory") return dir;
        if (cmd === "agent_connect") {
          ws = new WebSocket(discovery.url);
          await new Promise((ok, fail) => {
            ws.onerror = fail;
            ws.onopen = () =>
              ws.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 0,
                  method: "hello",
                  params: { version: discovery.version, token: discovery.token },
                }),
              );
            ws.onmessage = (e) => {
              if (JSON.parse(e.data).result?.instanceId !== discovery.instanceId)
                return fail(new Error("hello failed"));
              ws.onmessage = (e) => args.messages.receive({ type: "frame", frame: e.data });
              ws.onclose = () => args.messages.receive({ type: "closed" });
              ok();
            };
          });
          return { connectionId: "bench" };
        }
        if (cmd === "agent_send") {
          const frame = JSON.parse(args.frame);
          if (frame.method === "session.history") window.benchHistory.push(frame.params);
          ws.send(args.frame);
          return;
        }
        if (cmd === "agent_disconnect") {
          ws?.close();
          return;
        }
      },
    },
  };
}

async function measure(engine, origin, daemon, size, rpc) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    page.on("pageerror", (e) => console.error(e.message));
    await page.addInitScript(installBridge, { dir, discovery: daemon.discovery });
    await page.goto(origin);
    const field = page.getByRole("textbox", { name: "Message" });
    await field.fill("/resume");
    await field.press("Enter");
    const session = page
      .getByRole("dialog", { name: "Recent sessions" })
      .getByRole("button").filter({ has: page.getByText(engine.name() + "-" + size, { exact: true }) });
    await expect(session).toBeVisible();
    const seeks = [];
    for (const after of [0, Math.floor(size / 2), size - 100]) {
      const t = performance.now();
      const result = await rpc.rpc("session.history", {
        sessionId: engine.name() + "-" + size,
        after,
        limit: 100,
      });
      assert.equal(result.timeline[0].sequence, after + 1);
      assert.equal(result.timeline.length, 100);
      seeks.push(+(performance.now() - t).toFixed(1));
    }
    const start = performance.now();
    await session.click();
    const list = page.getByRole("region", { name: "Conversation" });
    await expect(list.locator(`[data-chat-row="row:${size}"]`)).toBeInViewport();
    const opened = performance.now() - start;
    const cdp = engine === chromium ? await page.context().newCDPSession(page) : undefined;
    async function heapMiB() {
      if (!cdp) return;
      await cdp.send("HeapProfiler.collectGarbage");
      return Math.round(((await cdp.send("Runtime.getHeapUsage")).usedSize / 1048576) * 10) / 10;
    }
    const openHeapMiB = await heapMiB();
    const retained = () =>
      page.locator("[data-retained-items]").evaluate((el) => Number(el.dataset.retainedItems));
    let maxItems = await retained(),
      maxRows = 0;
    const times = [];
    // Reveal 2,400 items. Each prepend must keep the reader in their old page.
    for (let i = 0; i < 24; i++) {
      const t = performance.now(),
        expected = size - 100 * (i + 1);
      await list.evaluate((el) => {
        el.scrollTop = el.clientHeight - el.scrollHeight + 150;
      });
      await page.waitForFunction(
        (seq) => window.benchHistory.some((p) => p.before === seq + 1 && p.after === undefined),
        expected,
      );
      await page.waitForFunction(() => {
        const el = document.querySelector(".agent-transcript");
        return el.scrollHeight - el.clientHeight + el.scrollTop > 300;
      });
      times.push(performance.now() - t);
      maxItems = Math.max(maxItems, await retained());
      maxRows = Math.max(maxRows, await list.locator("[data-transcript-key]").count());
    }
    assert(maxItems <= 600 && maxRows <= 80, `history grew to ${maxItems} items and ${maxRows} mounted rows`);
    // Prepending an estimated page measures newly visible rows over the next frames.
    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => requestAnimationFrame(r));
    });
    const anchor = await list.evaluate((el) => {
      const row = Array.from(el.querySelectorAll("[data-chat-row]")).find(
        (x) => x.getBoundingClientRect().bottom > el.getBoundingClientRect().top,
      );
      return { id: row.dataset.chatRow, y: row.getBoundingClientRect().top };
    });
    const pagedHeapMiB = await heapMiB();
    const id = engine.name() + "-" + size;
    await rpc.rpc("session.send", {
      sessionId: id,
      text: "Benchmark the live response",
      clientMessageId: crypto.randomUUID(),
    });
    await expect
      .poll(() => rpc.events.filter((e) => e.sessionId === id && e.type === "session.status").at(-1)?.status)
      .toBe("idle");
    const drift = await list
      .locator(`[data-chat-row="${anchor.id}"]`)
      .evaluate((el, y) => Math.abs(el.getBoundingClientRect().top - y), anchor.y);
    maxItems = Math.max(maxItems, await retained());
    assert(maxItems <= 600, `streaming retained ${maxItems} items`);
    assert(drift < 2, `reading position moved by ${drift}px`);
    const jump = performance.now();
    await page.getByRole("button", { name: "Jump to latest" }).click();
    await expect(list.getByText(/token token token/).last()).toBeInViewport();
    const jumped = performance.now() - jump;
    // Revisit a previously evicted page using the scrollbar.
    const previousRequests = await page.evaluate(() => window.benchHistory.length);
    await list.evaluate((el) => {
      el.scrollTop = -(el.scrollHeight - el.clientHeight) * 0.65;
    });
    await expect
      .poll(() =>
        list.evaluate((el, start) => {
          const viewport = el.getBoundingClientRect();
          const reads = window.benchHistory.slice(start).filter((p) => p.after !== undefined);
          return [...el.querySelectorAll('[data-chat-row^="row:"]')].some((row) => {
            const bounds = row.getBoundingClientRect();
            const sequence = Number(row.dataset.chatRow.slice(4));
            return (
              bounds.bottom > viewport.top &&
              bounds.top < viewport.bottom &&
              reads.some((p) => sequence > p.after && sequence < p.before)
            );
          });
        }, previousRequests),
      )
      .toBe(true);
    maxItems = Math.max(maxItems, await retained());
    maxRows = Math.max(maxRows, await list.locator("[data-transcript-key]").count());
    assert(maxItems <= 600 && maxRows <= 80, `seeking retained ${maxItems} items and mounted ${maxRows} rows`);
    console.log(
      JSON.stringify({
        engine: engine.name(),
        size,
        openMs: Math.round(opened),
        pageMedianMs: Math.round(times.sort((a, b) => a - b)[12]),
        jumpMs: Math.round(jumped),
        maxRetainedItems: maxItems,
        maxMountedRows: maxRows,
        streamDriftPx: drift,
        seekMs: seeks,
        openHeapMiB,
        pagedHeapMiB,
      }),
    );
  } finally {
    await browser.close();
  }
}

let web, daemon, rpc;
try {
  await seed();
  web = await preview({
    root: resolve("packages/ui"),
    configFile: false,
    preview: { host: "127.0.0.1", port: 0 },
  });
  const origin = "http://127.0.0.1:" + web.httpServer.address().port;
  daemon = await startDaemon({ dataDir: dir, port: 0, origin }, [provider]);
  rpc = await connect(daemon.discovery);
  for (const engine of [chromium, webkit])
    for (const size of sizes) {
      await rpc.rpc("session.subscribe", { sessionId: engine.name() + "-" + size });
      await measure(engine, origin, daemon, size, rpc);
      await rpc.rpc("session.unsubscribe", { sessionId: engine.name() + "-" + size });
    }
} finally {
  rpc?.close();
  await daemon?.close();
  await web?.close();
  await rm(dir, { recursive: true, force: true });
}
