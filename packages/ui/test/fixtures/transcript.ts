import type { SessionEventBody } from "@unimux/daemon-protocol";

export type SeedEvent = Exclude<SessionEventBody, {type: "message.assistant"}>
  | Omit<Extract<SessionEventBody, {type: "message.assistant"}>, "startSequence" | "startedAt">;

// A single turn can span many pages without adding a single visible row.
export function longTurn(count: number, turnId: string): SeedEvent[] {
  return Array.from({ length: count }, (_, i): SeedEvent => {
    const itemId = "step-" + i;
    if (i % 8 === 0) return {
      type: "message.assistant", turnId, itemId, phase: "commentary", text: "Checking file " + i,
    };
    if (i % 3 === 0) return {
      type: "activity.updated", turnId, itemId, category: "reasoning", name: "Review",
      detail: "Inspecting the result. ".repeat(i % 9 + 1), status: "completed",
    };
    return {
      type: "tool.updated", turnId, itemId, category: "read", name: "Read",
      paths: ["src/file-" + i + ".ts"], status: "completed",
    };
  });
}

export function wideTable(columns: number, rows: number) {
  const line = (value: string) => "|" + (value + "|").repeat(columns);
  return [line("Column"), line("---"), ...Array.from({length: rows}, (_, i) => line("Cell " + i))].join("\n");
}

// Vary the density of visible rows independently of the transport's page size.
export const histories = [
  { name: "short chat", size: 10, width: 650, pageSize: 100, work: [0] },
  { name: "dense exchanges", size: 100, width: 650, pageSize: 16, work: [0, 1] },
  { name: "long investigations", size: 1_000, width: 690, pageSize: 100, delayMs: 45, work: [290, 4, 130, 0, 340] },
  { name: "narrow rich output", size: 10_000, width: 430, pageSize: 40, delayMs: 45, work: [0, 3, 15, 2] },
  { name: "mixed turn lengths", size: 100_000, width: 1100, pageSize: 100, work: [1, 14, 82, 177, 1, 0, 5] },
];

export function* conversation({ size, work }: typeof histories[number]): Generator<SeedEvent> {
  const table = wideTable(24, 18);
  // Build from the newest turn so each scenario exercises its full pattern near the tail.
  const turns: number[] = [];
  for (let remaining = size; remaining >= 3;) {
    const count = Math.min(work[turns.length % work.length]!, remaining - 3);
    // Include a short remainder in the oldest turn.
    const length = remaining - count < 6 ? remaining - 3 : count;
    turns.push(length);
    remaining -= length + 3;
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    const turnId = "fixture-" + i;
    yield {type: "message.user", turnId, text: ("Prompt " + i + " ").repeat(i % 13 === 5 ? 250 : 2)};
    yield* longTurn(turns[i]!, turnId);
    const text = i % 11 === 0 ? table
      : i % 5 === 2 ? "~~~diff\n+ change\n- old\n~~~"
      : i % 3 === 1 ? "**Result**\n\n- first\n- second\n\n$y=x$"
      : "Finished task " + i;
    yield {type: "message.assistant", turnId, itemId: "result", phase: "final", text};
    yield {type: "session.status", turnId, status: "idle", outcome: "completed"};
  }
}
