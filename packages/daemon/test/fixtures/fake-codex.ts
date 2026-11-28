import { createInterface } from "node:readline";

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: { decision?: string; answers?: Record<string, { answers: string[] }> };
}

const lines = createInterface({ input: process.stdin });
let turn = 0;
let turnId = "";
const threadId = "fixture-codex-thread";
let resumed = false;
let stallInterrupt = false;
let sendDiffs = true;
let background = false;
let activeGoal = false;

const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id: number | undefined, result: unknown) => send({ id, result });
const notify = (method: string, params: Record<string, unknown>) =>
  send({ method, params: { threadId, turnId, ...params } });

function finish(text: string) {
  const item = { id: "assistant", type: "agentMessage", text };
  notify("item/agentMessage/delta", { itemId: item.id, delta: text });
  notify("item/completed", { item });
  notify("turn/completed", { turn: { id: turnId, status: "completed" } });
}

lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line) as Message;
  if (method === "initialize") {
    const capabilities = params?.capabilities as { optOutNotificationMethods?: string[] } | undefined;
    sendDiffs = !capabilities?.optOutNotificationMethods?.includes("turn/diff/updated");
    reply(id, { userAgent: "fixture" });
  }
  if (method === "thread/start") reply(id, { thread: { id: threadId } });
  if (method === "thread/loaded/list") reply(id, { data: background ? [threadId, "child"] : [threadId], nextCursor: null });
  if (method === "thread/read") reply(id, { thread: { status: { type: "idle" } } });
  if (method === "thread/backgroundTerminals/list") {
    reply(id, { data: background && params?.threadId === "child" ? [{ processId: "task" }] : [], nextCursor: null });
  }
  if (method === "thread/goal/get") reply(id, { goal: activeGoal ? { status: "active" } : null });
  if (method === "thread/resume") {
    resumed = params?.threadId === threadId && params.excludeTurns === true;
    reply(id, { thread: { id: threadId } });
  }
  if (method === "turn/start") {
    turnId = `fixture-turn-${++turn}`;
    const input = params?.input as { text: string }[];
    notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
    reply(id, { turn: { id: turnId, status: "inProgress" } });
    stallInterrupt = input[0]?.text === "stalled interrupt";
    switch (input[0]?.text) {
      case "approve":
        notify("item/started", { item: { id: "tool", type: "commandExecution", command: "echo ready" } });
        send({ id: "approve", method: "item/commandExecution/requestApproval", params: {
          threadId, turnId, command: "echo ready", itemId: "tool",
        } });
        break;
      case "question":
        send({ id: "question", method: "item/tool/requestUserInput", params: {
          threadId, turnId, questions: [{ id: "color", header: "Color", question: "Which?", options: [{ label: "Blue" }] }],
        } });
        break;
      case "start background":
        background = true;
        finish("started work in a child");
        break;
      case "finish background":
        background = false;
        finish("no background work");
        break;
      case "start goal":
        activeGoal = true;
        finish("goal active");
        break;
      case "finish goal":
        activeGoal = false;
        finish("goal finished");
        break;
      case "large diff":
        if (sendDiffs) notify("turn/diff/updated", { diff: "x".repeat(9 * 1024 * 1024) });
        finish("finished without a cumulative diff");
        break;
      case "crash":
        notify("item/started", { item: { id: "failed-tool", type: "commandExecution", command: "build" } });
        process.stdout.write("", () => process.exit(3));
        break;
      case "stalled interrupt":
        notify("item/started", { item: { id: "interrupted-tool", type: "commandExecution", command: "wait" } });
        notify("item/agentMessage/delta", { itemId: "waiting", delta: "provider started" });
        break;
      case "interrupt": break;
      default: finish(resumed ? "resumed" : "new");
    }
  }
  if (method === "turn/interrupt") {
    reply(id, {});
    if (!stallInterrupt) notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
  }
  if (!method && String(id) === "approve") {
    notify("item/completed", { item: { id: "tool", type: "commandExecution", exitCode: 0 } });
    finish(result?.decision ?? "missing decision");
  }
  if (!method && String(id) === "question") finish(result?.answers?.color?.answers[0] ?? "missing answer");
});
