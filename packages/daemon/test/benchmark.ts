import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToIo, setTimeout as delay } from "node:timers/promises";
import type { SessionEvent, SessionSummary } from "@unimux/daemon-protocol";
import { startDaemon } from "../src/daemon.js";
import type { Provider, ProviderTurn } from "../src/services/agent/providers/types.js";
import { connect } from "./client.js";

const sessionCount = 10;
const deltasPerSession = 100;
const turns = new Set<ProviderTurn>();
const stop = Promise.withResolvers<void>();
const provider: Provider = {
  id: "benchmark",
  name: "Benchmark fixture",
  async probe() { return { available: true }; },
  async open() {
    return {
      closed: false,
      async run(_text, turn) {
        turns.add(turn);
        await stop.promise;
        turns.delete(turn);
        return { outcome: "completed" };
      },
      async interrupt() {},
      async close() {},
    };
  },
};

const dataDir = await mkdtemp(join(tmpdir(), "unimux-bench-"));
const daemon = await startDaemon({ dataDir, port: 0 }, [provider]);
try {
  const client = await connect(daemon.discovery);
  const latencies: number[] = [];
  client.socket.on("message", (data) => {
    const event = JSON.parse(data.toString()).params as SessionEvent | undefined;
    if (event?.type === "message.delta") latencies.push(performance.now() - Number(event.delta));
  });

  await Promise.all(Array.from({ length: sessionCount }, async (_, index) => {
    const { id: sessionId } = await client.rpc<SessionSummary>("session.create", { provider: provider.id, cwd: dataDir });
    await client.rpc("session.subscribe", { sessionId });
    await client.rpc("session.send", { sessionId, clientMessageId: String(index), text: "benchmark" });
  }));
  if (turns.size !== sessionCount) throw new Error("Expected all sessions to be running");

  for (let index = 0; index < deltasPerSession; index++) {
    for (const turn of turns) {
      turn.update({ type: "message.delta", itemId: "output", delta: String(performance.now()) });
    }
    await yieldToIo();
  }

  const expected = sessionCount * deltasPerSession;
  for (let attempts = 0; latencies.length < expected && attempts < 100; attempts++) await delay(10);
  if (latencies.length !== expected) throw new Error(`Received ${latencies.length}/${expected} deltas`);
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1];
  if (p95 === undefined) throw new Error("Missing latency measurements");
  console.log(JSON.stringify({ sessions: sessionCount, deltas: expected, forwardingP95Ms: Number(p95.toFixed(2)) }));
} finally {
  stop.resolve();
  await daemon.close();
  await rm(dataDir, { recursive: true, force: true });
}
