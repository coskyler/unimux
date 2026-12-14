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
