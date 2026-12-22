import { expect, test } from "@playwright/test";
import type { SessionEventBody, SessionSnapshot } from "@unimux/daemon-protocol";
import { AgentClient } from "../src/agentClient/client";
import { fromSnapshot, withEvent } from "../src/agentClient/session";
import { historySnapshot, TranscriptHistory } from "../src/windows/agent/transcriptHistory";
import { projectTranscriptWindow } from "../src/windows/agent/transcriptWindow";

test("a hidden transcript releases rolled pages while live requests remain actionable", () => {
  const at = "2026-01-01T00:00:00Z";
  const snapshot: SessionSnapshot = {
    workState: "idle",
    session: { id: "s", cwd: "/", loginId: "codex", status: "idle", turnId: null, createdAt: at, updatedAt: at },
    sequence: 0,
    historyBefore: null,
    timeline: [],
    pendingRequests: [],
  };
  let data = fromSnapshot(snapshot);
  const client = new AgentClient(undefined);
  let update: () => void = () => {};
  client.follow = (_, listener) => {
    update = listener;
    return () => {};
  };
  client.getSession = () => ({ phase: "ready", data });
  const history = new TranscriptHistory(client, data);
  const stop = history.follow();
  data = withEvent(data, {
    sessionId: "s",
    at,
    sequence: 1,
    type: "request.opened",
    request: {
      id: "approval",
      kind: "approval",
      turnId: null,
      title: "Approve?",
      choices: [{ id: "deny", label: "Deny", effect: "deny" }],
    },
  });
  update();
  data = withEvent(data, {
    type: "message.user",
    sessionId: "s",
    sequence: 2,
    at,
    turnId: "2",
    clientMessageId: "steer",
    steering: { status: "accepted" },
    text: "guidance",
  });
  update();
  for (let sequence = 3; sequence <= 3000; sequence++) {
    data = withEvent(data, {
      type: "message.user",
      sessionId: "s",
      sequence,
      at,
      turnId: String(sequence),
      text: String(sequence),
    });
    update();
  }
  expect(data.items.length).toBeLessThanOrEqual(202);
  expect(data.items.find((item) => item.id === "user:steer")?.sequence).toBe(2);
  expect(data.pending.map((r) => r.id)).toEqual(["approval"]);
  expect(history.snapshot().pages.length).toBeGreaterThan(20);
  expect(history.snapshot().pages.filter((page) => page.items)).toHaveLength(1);
  expect(history.snapshot().pages[0]!.first).toBe(1);
  data = withEvent(data, {
    type: "request.closed",
    at,
    sessionId: "s",
    sequence: 3001,
    requestId: "approval",
    resolution: { status: "expired" },
  });
  update();
  expect(data.pending).toEqual([]);
  data = withEvent(data, {
    type: "message.delivery",
    sessionId: "s",
    sequence: 3002,
    at,
    turnId: "2",
    clientMessageId: "steer",
    steering: { status: "applied" },
  });
  update();
  expect(data.lastChange).toMatchObject({
    id: "user:steer",
    sequence: 2,
    revision: 3002,
    steering: { status: "applied" },
  });
  expect(data.items.some((item) => item.id === "user:steer")).toBe(false);
  stop();
});

test("very deep revealed histories keep spacer geometry within browser scroll limits", () => {
  const pages = Array.from({ length: 10_000 }, (_, i) => ({
    first: 100 * i + 1,
    before: 100 * i + 101,
    height: 7000,
  }));
  const { rows, retainedItems } = projectTranscriptWindow(undefined, historySnapshot(pages), new Set(), {
    live: false,
    stopping: false,
    sending: false,
  });
  expect(retainedItems).toBe(0);
  expect(rows).toHaveLength(10_000);
  expect(rows.reduce((sum, row) => sum + row.spacerHeight!, 0)).toBeCloseTo(4_000_000);
});

test("evicted activity reserves one disclosure until expanded and leaves other turns alone", () => {
  const pages = ["a", "a", "b", "b"].map((turn, i) => ({
    first: i * 100 + 1, before: (i + 1) * 100 + 1, height: 5000, work: new Map([["work:" + turn, "detail" as const]]),
  }));
  const project = (...expanded: string[]) => projectTranscriptWindow(undefined, historySnapshot(pages), new Set(expanded), {
    live: false, stopping: false, sending: false,
  }).rows;
  expect(project().map(row => row.page)).toEqual([pages[0], pages[2]]);
  expect(project("work:a").map(row => row.page)).toEqual([pages[0], pages[1], pages[2]]);
  expect(project("work:a", "work:b").map(row => row.spacerHeight)).toEqual(pages.map(page => page.height));
});

function runningTranscript() {
  const at = "2026-01-01T00:00:00Z";
  const turnId = "current";
  let data = fromSnapshot({
    session: { id: "s", cwd: "/", loginId: "codex", status: "running", turnId, createdAt: at, updatedAt: at },
    sequence: 0, timeline: [], pendingRequests: [], historyBefore: null, workState: "working",
  });
  const client = new AgentClient(undefined);
  let notify = () => {};
  client.follow = (_, listener) => { notify = listener; return () => {}; };
  client.getSession = () => ({ phase: "ready", data });
  const history = new TranscriptHistory(client, data);
  const stop = history.follow();
  return {
    at, turnId, history, stop,
    emit(event: SessionEventBody) {
      data = withEvent(data, { ...event, at, sessionId: "s", sequence: data.sequence + 1 });
      notify();
    },
    reconnect() {
      data = fromSnapshot({
        session: data.session, sequence: data.sequence + 1, historyBefore: data.historyBefore,
        timeline: data.items.slice(-100), pendingRequests: [], workState: data.workState,
      });
      notify();
    },
    project(...expanded: string[]) {
      return projectTranscriptWindow(data, history.snapshot(), new Set(expanded),
        { live: true, stopping: false, sending: false });
    },
  };
}

test("streaming the live tail does not rescan turn outcomes on evicted pages", () => {
  const { turnId, history, emit, project, stop } = runningTranscript();
  for (let i = 0; i < 1000; i++) {
    emit({ type: "message.user", turnId: "past" + i, text: "Earlier" });
    emit({ type: "session.status", turnId: "past" + i, status: "idle", outcome: "completed", overlapping: true });
  }
  let visits = 0;
  const evicted = history.snapshot().pages.filter(page => !page.items);
  expect(evicted.length).toBeGreaterThan(10);
  for (const page of evicted) {
    const { outcomes } = page;
    Object.defineProperty(page, "outcomes", { get() { visits++; return outcomes; } });
  }
  project();
  visits = 0;
  for (let i = 0; i < 20; i++) {
    emit({ type: "message.delta", turnId, itemId: "current", phase: "final", delta: " word" });
    expect(project().rows.at(-1)?.id).toBe("assistant:current:current");
  }
  expect(visits).toBe(0);
  stop();
});

for (const mixed of [false, true]) {
  test("evicted pages follow the same work visibility as loaded rows" + (mixed ? " across turns" : ""), () => {
    const { at, turnId, history, emit, project, stop } = runningTranscript();
    function visible(...expanded: string[]) {
      const { rows } = project(...expanded);
      return {
        gaps: rows.filter(row => !row.entry).length,
        progress: rows.some(row => row.entry?.kind === "item" && row.entry.item.type === "message.assistant" &&
          row.entry.item.phase === "commentary"),
      };
    }
    for (let i = 0; i < 400; i++) {
      const itemId = String(i);
      if (i % 10 === 0) emit({ type: "message.assistant", itemId, turnId, phase: "commentary", text: "Progress", startSequence: i + 1, startedAt: at });
      else emit({ type: "tool.updated", itemId, turnId: mixed && i % 2 ? "other" : turnId,
        category: "read", name: "Read", status: "completed" });
    }
    const evicted = history.snapshot().pages.filter(page => !page.items);
    expect(evicted.length).toBeGreaterThan(0);
    const open = { gaps: evicted.length, progress: true };
    const folded = { gaps: 0, progress: false };
    expect(visible()).toEqual(open);
    emit({ type: "message.delta", itemId: "interim", turnId, phase: "final", delivery: "async", delta: "Interim" });
    expect(visible()).toEqual(open);
    emit({ type: "message.delta", itemId: "answer", turnId, phase: "final", delta: "Answer" });
    expect.soft(visible()).toEqual(folded);
    expect(visible("work:current")).toEqual(open);
    expect.soft(visible("work:other")).toEqual({ ...folded, gaps: mixed ? evicted.length : 0 });
    emit({ type: "tool.updated", itemId: "more", turnId, category: "read", name: "Read", status: "running" });
    expect(visible()).toEqual(open);
    emit({ type: "session.status", turnId, status: "idle", outcome: "completed" });
    expect.soft(visible()).toEqual(folded);
    expect(visible("work:current")).toEqual(open);
    expect(evicted.every(page => !page.items)).toBe(true);
    stop();
  });
}

for (const result of ["completed", "interrupted", "completed with an answer"] as const) {
  test(`evicting the result (${result}) preserves the label on visible work`, () => {
    const { turnId, emit, project, history, stop } = runningTranscript();
    const read = (i: number) => emit({ type: "tool.updated", turnId, itemId: String(i),
      name: "Read", category: "read", status: "completed" });
    read(0);
    for (let i = 1; i < 120; i++) read(i);
    history.holdReadingRow(1);
    const outcome = result === "interrupted" ? "interrupted" : "completed";
    if (result === "completed with an answer") emit({ type: "message.assistant", itemId: "answer", turnId,
      text: "Final", phase: "final", startSequence: 121, startedAt: "2026-01-01T00:00:00Z" });
    emit({ type: "session.status", turnId, status: "idle", outcome });
    const header = () => project().rows.find(row => row.id === "work:" + turnId)?.entry;
    const before = header();
    expect(before).toMatchObject({ label: outcome === "completed" ? "Worked" : "Stopped" });
    for (let i = 121; i < 500; i++) read(i);
    expect(history.snapshot().pages[0]?.items).toBeDefined();
    expect(history.snapshot().pages[1]?.items).toBeUndefined();
    expect.soft(header()).toEqual(before);
    const gaps = project().rows.filter(row => !row.entry);
    expect(gaps).toHaveLength(result === "completed with an answer" ? 1 : 0);
    stop();
  });
}

for (const offline of [false, true]) {
  test("a media result reopens just its original history page after " + (offline ? "reconnect" : "a live update"), () => {
    const { turnId, history, emit, project, reconnect, stop } = runningTranscript();
    const image = { type: "tool.updated", category: "image", turnId, itemId: "image", name: "Image" } as const;
    emit({ ...image, status: "running" });
    for (let i = 1; i < 400; i++) {
      emit({ type: "tool.updated", itemId: String(i), turnId, name: "Read", category: "read", status: "completed" });
    }
    const gaps = () => project().rows.filter(row => !row.entry).map(row => row.page?.first);
    expect(history.snapshot().pages[0]?.items).toBeUndefined();
    expect(gaps()).toEqual([]);
    emit({ ...image, status: "running", progress: "Rendering" });
    expect(gaps()).toEqual([]);
    if (offline) reconnect();
    else emit({ ...image, status: "completed", attachments: [
      { id: "a".repeat(64), name: "chart.png", mimeType: "image/png", size: 80 },
    ] });
    // A fresh snapshot no longer retains this finished operation. The
    // original page must now be eligible to load the inline result.
    expect(gaps()).toEqual([1]);
    stop();
  });
}

test("an offline interval loads from either edge and ignores superseded reads", async () => {
  const at = "2026-01-01T00:00:00Z";
  const timeline = Array.from({ length: 855 }, (_, index) => ({
    type: "message.user" as const, id: "user:" + index, text: String(index), turnId: String(index),
    sequence: index + 1, revision: index + 1, sessionId: "s", at,
  }));
  function snapshot(sequence: number) {
    return fromSnapshot({
      session: { id: "s", cwd: "/", loginId: "codex", status: "idle", turnId: null, createdAt: at, updatedAt: at },
      workState: "idle", sequence, pendingRequests: [], historyBefore: sequence - 99,
      timeline: timeline.slice(sequence - 100, sequence),
    });
  }
  const client = new AgentClient(undefined);
  let data = snapshot(200);
  let update = () => {};
  const firstRead = Promise.withResolvers<void>();
  let requests = 0;
  client.follow = (_, listener) => { update = listener; return () => {}; };
  client.getSession = () => ({ phase: "ready", data });
  Object.assign(client, {
    async request(method: string, { after, before, limit = 100 }: { after?: number; before: number; limit?: number }) {
      expect(method).toBe("session.history");
      if (++requests === 1) await firstRead.promise;
      const candidates = timeline.filter(row => row.sequence > (after ?? 0) && row.sequence < before);
      const page = after === undefined ? candidates.slice(-limit) : candidates.slice(0, limit);
      return { timeline: page, historyBefore: after === undefined && candidates.length > limit ? page[0]!.sequence : null };
    },
  });
  const history = new TranscriptHistory(client, data);
  const stop = history.follow();
  const keepLoaded = () => ({ pinned: new Set(history.snapshot().pages), atTail: false, heights: new Map() });
  const earlier = () => history.setViewport({ ...keepLoaded(), earlier: true, near: new Map() });
  earlier();
  history.holdReadingRow(150);
  data = snapshot(855);
  update();
  firstRead.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(history.snapshot().before).toBe(101);
  earlier();
  await expect.poll(() => history.snapshot().before).toBeNull();
  let forward = true;
  for (let count = 0; count < 12; count++) {
    const gap = history.snapshot().pages.find(page => !page.items);
    if (!gap) break;
    const { first, before } = gap;
    const previous = requests;
    history.setViewport({
      ...keepLoaded(), earlier: false, near: new Map([[gap, forward ? "start" : "end"]]),
    });
    await expect.poll(() => !!gap.items).toBe(true);
    expect(requests - previous).toBe(1);
    const page = history.snapshot().pages.find(range => range.items && (forward ? range.first === first : range.before === before));
    expect(page?.items?.length).toBeLessThanOrEqual(100);
    forward = !forward;
  }
  expect(history.snapshot().before).toBeNull();
  const loaded = history.snapshot().pages.flatMap(page => page.items ?? []).concat(data.items);
  expect(loaded.map(row => row.id)).toEqual(timeline.map(row => row.id));
  stop();
});
