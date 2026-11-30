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
let interruptCommands = false;
let terminalCleanupFails = false;
const commands = new Map<string, string>();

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
    reply(id, { userAgent: process.argv[2] ?? "unimux/0.156.0 (fixture)" });
  }
  if (method === "collaborationMode/list") {
    if (process.argv.includes("--no-modes")) send({ id, error: { code: -32601, message: "Method not found" } });
    else reply(id, { data: [{ mode: "default" }, { mode: "plan" }] });
  }
  if (method === "thread/start") reply(id, { thread: { id: threadId } });
  if (method === "model/list") reply(id, { data: [{ model: "fixture", displayName: "Fixture", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "high" }], serviceTiers: [{ id: "priority", name: "Fast" },
      ...(process.argv.includes("--flex") ? [{ id: "flex", name: "Catalog Flex" }] : [])] }], nextCursor: null });
  if (method === "account/read") reply(id, { account: null, requiresOpenaiAuth: true });
  if (method === "account/login/start") reply(id, { loginId: "fixture-login", authUrl: "https://auth.openai.com/oauth/authorize" });
  if (method === "account/login/cancel") reply(id, {});
  if (method === "skills/list") {
    reply(id, { data: [{ cwd: process.cwd(), skills: [
      { name: "fixture-skill", path: "fixture/SKILL.md", description: "Fixture skill", enabled: true },
      { name: "disabled", path: "disabled/SKILL.md", enabled: false },
    ] }] });
  }
  if (method === "thread/compact/start") {
    // The native acknowledgment has no turn ID, and notifications can arrive before it.
    notify("turn/completed", { turn: { id: "unrelated", status: "completed" } });
    turnId = `compact-${++turn}`;
    const item = { id: "compaction", type: "contextCompaction" };
    notify("item/started", { item });
    notify("item/completed", { item });
    notify("turn/completed", { turn: { id: turnId, status: "completed" } });
    reply(id, {});
  }
  if (method === "thread/loaded/list") reply(id, { data: background ? [threadId, "child"] : [threadId], nextCursor: null });
  if (method === "thread/read") reply(id, { thread: { status: { type: "idle" } } });
  if (method === "thread/backgroundTerminals/list") {
    if (params?.limit === 64) {
      const entries = [...commands].map(([itemId, processId]) => ({ itemId, processId }));
      reply(id, params.cursor === "later" ? { data: entries.slice(1), nextCursor: null } :
        { data: entries.slice(0, 1), nextCursor: entries.length > 1 ? "later" : null });
    } else {
      reply(id, { data: background && params?.threadId === "child" ? [{ processId: "task" }] : [], nextCursor: null });
    }
  }
  if (method === "thread/backgroundTerminals/terminate") {
    if (terminalCleanupFails) {
      send({ id, error: { code: -32000, message: "fixture cleanup failure" } });
    } else {
      const entry = [...commands].find(([, processId]) => processId === params?.processId);
      setTimeout(() => reply(id, { terminated: !!entry && commands.delete(entry[0]) }), 180);
    }
  }
  if (method === "thread/goal/get") reply(id, { goal: activeGoal ? { status: "active" } : null });
  if (method === "thread/resume") {
    resumed = params?.threadId === threadId && params.excludeTurns === true;
    reply(id, { thread: { id: threadId } });
  }
  if (method === "turn/start") {
    turnId = `fixture-turn-${++turn}`;
    send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex",
      primary: { usedPercent: 42, windowDurationMins: 300 } } } });
    const input = params?.input as { type?: string; text?: string; name?: string; path?: string }[];
    const text = input[0]?.text;
    if (text === "early unrelated") {
      notify("turn/started", { turn: { id: "autonomous", status: "inProgress" } });
      notify("item/agentMessage/delta", { turnId: "autonomous", itemId: "stale", delta: "wrong turn" });
      send({ id: "stale-approval", method: "item/commandExecution/requestApproval", params: {
        threadId, turnId: "autonomous", command: "echo stale", cwd: process.cwd(), itemId: "stale",
      } });
      notify("turn/completed", { turn: { id: "autonomous", status: "completed" } });
    }
    notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
    if (text !== "approve") reply(id, { turn: { id: turnId, status: "inProgress" } });
    stallInterrupt = text === "stalled interrupt";
    interruptCommands = text === "interrupt commands" || text === "interrupt cleanup failure";
    terminalCleanupFails = text === "interrupt cleanup failure";
    switch (text) {
      case "inspect settings":
        finish(JSON.stringify({ model: params?.model, mode: params?.collaborationMode, approval: params?.approvalPolicy,
          speed: params?.serviceTier, effort: params?.effort, reviewer: params?.approvalsReviewer }));
        break;
      case "$fixture-skill inspect": {
        const skill = input[1];
        finish(skill?.type === "skill" && skill.name === "fixture-skill" && skill.path === "fixture/SKILL.md"
          ? "skill received" : "invalid skill input");
        break;
      }
      case "approve":
        notify("item/started", { item: { id: "tool", type: "commandExecution", command: "echo ready", cwd: process.cwd() } });
        send({ id: "approve", method: "item/commandExecution/requestApproval", params: {
          threadId, turnId, itemId: "tool", additionalPermissions: { fileSystem: { read: [process.cwd()] } },
        } });
        reply(id, { turn: { id: turnId, status: "inProgress" } });
        break;
      case "approve patch":
      case "oversized patch":
      case "missing patch":
        if (text !== "missing patch") {
          notify("item/started", { item: { id: "unrelated", type: "fileChange", changes: [
            { path: "unrelated.json", kind: { type: "update" }, diff: "-old\n+ignore" },
          ] } });
          notify("item/started", { item: { id: "patch", type: "fileChange", changes: [
            { path: "settings.json", kind: { type: "update" }, diff: text === "oversized patch"
              ? "x".repeat(17 * 1024) : "-before\n+after" },
          ] } });
        }
        send({ id: "patch-approval", method: "item/fileChange/requestApproval", params: { threadId, turnId, itemId: "patch" } });
        break;
      case "approve network":
        send({ id: "network-approval", method: "item/commandExecution/requestApproval", params: {
          threadId, turnId, itemId: "network", networkApprovalContext: { host: "fixture.invalid", protocol: "https" },
          availableDecisions: ["accept", "decline", "cancel"],
        } });
        break;
      case "unsupported terminal input":
      case "undisclosed subcommand":
        notify("item/started", { item: { id: "parent", type: "commandExecution", command: "echo parent", cwd: process.cwd() } });
        send({ id: "unsupported-approval", method: "item/commandExecution/requestApproval", params: {
          threadId, turnId, itemId: "parent", approvalId: "separate-callback",
          kind: text === "unsupported terminal input" ? "writeStdin" : "command",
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
      case "previous command":
        commands.set("previous", "previous-process");
        finish("previous");
        break;
      case "interrupt commands":
      case "interrupt cleanup failure":
        commands.set("known", "known-process");
        commands.set("listed", "listed-process");
        notify("item/started", {
          item: { id: "known", type: "commandExecution", processId: "known-process", status: "inProgress" },
        });
        notify("item/started", { item: { id: "listed", type: "commandExecution", status: "inProgress" } });
        break;
      case "inspect commands":
        finish([...commands.values()].join(","));
        break;
      case "early unrelated": break;
      default: finish(resumed ? "resumed" : "new");
    }
  }
  if (method === "turn/interrupt") {
    if (interruptCommands) {
      for (const interrupted of ["known", "listed"]) {
        notify("item/completed", { item: { id: interrupted, type: "commandExecution", status: "failed" } });
      }
      notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
      reply(id, {});
    } else {
      reply(id, {});
      if (!stallInterrupt) notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
    }
  }
  if (!method && String(id) === "approve") {
    notify("item/completed", { item: { id: "tool", type: "commandExecution", exitCode: 0 } });
    finish(result?.decision ?? "missing decision");
  }
  if (!method && String(id) === "question") finish(result?.answers?.color?.answers[0] ?? "missing answer");
  if (!method && ["patch-approval", "network-approval", "stale-approval", "unsupported-approval"].includes(String(id))) {
    finish(result?.decision ?? "missing decision");
  }
});
