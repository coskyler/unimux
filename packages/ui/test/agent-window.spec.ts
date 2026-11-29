import { expect, test, type Page } from "@playwright/test";
import type { PendingRequest, SessionEvent, SessionEventBody, SessionSummary } from "@unimux/agent-protocol";

const startAt = "2026-01-01T00:00:00.000Z";
const directory = "C:/checkout";

async function agentDaemon(page: Page) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let connections = 0;
  let activeConnection = "";
  let session: SessionSummary | undefined;
  let sequence = 0;
  let timeline: SessionEvent[] = [];
  let pendingRequests: PendingRequest[] = [];
  let loseNextReceipt = false;
  const receipts = new Map<string, string>();

  function send(packet: unknown) {
    return page.evaluate(({ id, packet }) => {
      const dispatch = (window as Window & { deliverAgentPacket?: (id: string, packet: unknown) => void }).deliverAgentPacket;
      dispatch?.(id, packet);
    }, { id: activeConnection, packet });
  }

  async function emit(body: SessionEventBody) {
    if (!session) throw new Error("Missing fixture session");
    const event: SessionEvent = { ...body, sessionId: session.id, sequence: ++sequence, at: startAt };
    if (body.type === "session.status") {
      session = { ...session, status: body.status, turnId: body.status === "idle" || body.status === "closed" ? null : body.turnId };
    }
    if (body.type === "request.opened") pendingRequests = [...pendingRequests, body.request];
    if (body.type === "request.closed") pendingRequests = pendingRequests.filter((item) => item.id !== body.requestId);
    if (body.type !== "message.delta" && body.type !== "request.opened" && body.type !== "request.closed") {
      timeline = [...timeline, event];
    }
    await send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: event }) });
  }

  await page.exposeBinding("agentFixtureInvoke", async (_, command: string, args?: { frame?: string }) => {
    if (command === "agent_connect") return { connectionId: activeConnection = String(++connections) };
    if (command === "agent_choose_directory") return directory;
    if (command !== "agent_send" || !args?.frame) return;
    const { id, method, params } = JSON.parse(args.frame) as { id: number; method: string; params: Record<string, unknown> };
    calls.push({ method, params });
    const respond = (result: unknown) => send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    switch (method) {
      case "providers.list":
        return respond([{ id: "claude", name: "Claude", available: true }, { id: "codex", name: "Codex", available: true }]);
      case "sessions.list": return respond(session && !params.before ? [session] : []);
      case "session.create":
        session = { id: "saved-session", provider: String(params.provider), cwd: String(params.cwd),
          status: "idle", turnId: null, createdAt: startAt, updatedAt: startAt };
        return respond(session);
      case "session.subscribe":
        return respond({ session, sequence, timeline, historyBefore: null, partialMessages: [], pendingRequests });
      case "session.send": {
        const clientMessageId = String(params.clientMessageId);
        const receipt = receipts.get(clientMessageId);
        if (receipt) return respond({ turnId: receipt });
        const turnId = `turn-${receipts.size + 1}`;
        receipts.set(clientMessageId, turnId);
        await emit({ type: "session.status", status: "running", turnId });
        await emit({ type: "message.user", turnId, text: String(params.text) });
        if (loseNextReceipt) {
          loseNextReceipt = false;
          return send({ type: "closed" });
        }
        return respond({ turnId });
      }
      case "session.respond":
        await emit({ type: "request.closed", requestId: String(params.requestId) });
        await emit({ type: "session.status", status: "running", turnId: session!.turnId });
        return respond(null);
      case "session.interrupt":
        await emit({ type: "session.status", status: "idle", outcome: "interrupted", turnId: String(params.turnId) });
        return respond({ accepted: true });
      case "session.reopen":
        await emit({ type: "session.status", status: "idle", turnId: null });
        return respond(session);
      default:
        return respond(null);
    }
  });

  await page.addInitScript(() => {
    class Channel {
      constructor(readonly receive: (packet: unknown) => void) {}
    }
    const channels = new Map<string, Channel>();
    const host = window as Window & {
      agentFixtureInvoke?(command: string, args?: Record<string, unknown>): Promise<{ connectionId: string }>;
    };
    Object.assign(host, {
      deliverAgentPacket: (id: string, packet: unknown) => channels.get(id)?.receive(packet),
      __TAURI__: {
        window: { getCurrentWindow: () => ({ setTitle: async () => {} }) },
        core: {
          Channel,
          async invoke(command: string, args?: Record<string, unknown>) {
            const result = await host.agentFixtureInvoke!(command, args?.messages ? { ...args, messages: undefined } : args);
            if (command === "agent_connect") channels.set(result.connectionId, args!.messages as Channel);
            return result;
          },
        },
      },
    });
  });

  return { calls, emit, dropReceipt: () => { loseNextReceipt = true; } };
}

async function startSession(page: Page, provider: string) {
  await page.getByLabel("Provider").selectOption(provider);
  await page.getByRole("button", { name: "Browse…" }).click();
  await expect(page.getByLabel("Working directory")).toHaveValue(directory);
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
}

test("Agent is the only initial tab and the default for new tabs", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("tab")).toHaveText(["Agent"]);
  await expect(page.getByRole("heading", { name: "Agent" })).toBeVisible();
  await expect(page.getByText("Open the unimux desktop app to connect to the agent daemon.")).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("tab")).toHaveText(["Agent", "Agent"]);
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveText(["Agent"]);
});

test("two panes follow one session, resolve a shared approval, stop, and restore after reload", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await startSession(page, "claude");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await page.getByRole("button", { name: "Recent sessions" }).click();
  await page.getByRole("button", { name: /Claude · idle/ }).click();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(2);
  expect(daemon.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(1);

  await page.getByRole("textbox", { name: "Message" }).first().fill("Explain the layout.");
  await page.getByRole("textbox", { name: "Message" }).first().press("Enter");
  await expect(page.getByText("Explain the layout.", { exact: true })).toHaveCount(2);
  await daemon.emit({ type: "message.delta", itemId: "answer", turnId: "turn-1", delta: "A shared " });
  await expect(page.getByText("A shared", { exact: true })).toHaveCount(2);
  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await daemon.emit({ type: "request.opened", request: {
    kind: "approval", id: "approval-1", turnId: "turn-1", title: "Read the project", detail: "Read-only directory listing",
    choices: [{ id: "allow", label: "Allow once" }],
  } });
  await expect(page.getByRole("region", { name: "Approval request" })).toHaveCount(2);
  await page.getByRole("button", { name: "Allow once" }).last().click();
  await expect(page.getByRole("region", { name: "Approval request" })).toHaveCount(0);

  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await daemon.emit({ type: "request.opened", request: {
    kind: "question", id: "question-1", turnId: "turn-1",
    questions: [{ id: "scope", prompt: "Which scope?", options: [{ id: "ui", label: "UI" }, { id: "all", label: "All" }] }],
  } });
  const question = page.getByRole("region", { name: "Agent questions" }).first();
  await question.getByRole("radio", { name: "UI" }).check();
  await question.getByRole("button", { name: "Submit answers" }).click();
  await expect(page.getByRole("region", { name: "Agent questions" })).toHaveCount(0);
  expect(daemon.calls.findLast(({ method }) => method === "session.respond")?.params.response).toEqual({ answers: { scope: ["ui"] } });

  await daemon.emit({ type: "message.assistant", itemId: "answer", turnId: "turn-1",
    startSequence: 3, startedAt: startAt, text: "A shared answer." });
  await expect(page.getByText("A shared answer.", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Stop", exact: true }).first().click();
  await expect(page.getByText("Turn stopped", { exact: true })).toHaveCount(2);
  await page.reload();
  await expect(page.getByText("A shared answer.", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Close Agent", exact: true }).first().click();
  await expect(page.getByText("A shared answer.", { exact: true })).toHaveCount(1);
  expect(daemon.calls.some(({ method }) => method === "session.unsubscribe")).toBe(false);
  expect(daemon.calls.filter(({ method }) => method === "session.create")).toHaveLength(1);
});

test("lost send receipts reuse the same ID and closed sessions reopen explicitly", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await startSession(page, "codex");
  daemon.dropReceipt();
  await page.getByRole("textbox", { name: "Message" }).fill("Only send this once");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry send" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText("Only send this once", { exact: true })).toHaveCount(1);
  const sends = daemon.calls.filter(({ method }) => method === "session.send");
  expect(sends).toHaveLength(2);
  expect(sends[1]?.params).toEqual(sends[0]?.params);

  await daemon.emit({ type: "session.status", status: "closed", turnId: null });
  const resume = page.getByRole("button", { name: "Resume session" });
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  expect(daemon.calls.filter(({ method }) => method === "session.reopen")).toHaveLength(1);
});
