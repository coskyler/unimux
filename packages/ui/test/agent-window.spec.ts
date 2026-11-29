import { expect, test, type Page } from "@playwright/test";
import type { PendingRequest, ProviderAuthState, SessionEvent, SessionEventBody, SessionSummary } from "@unimux/agent-protocol";

const startAt = "2026-01-01T00:00:00.000Z";
const directory = "C:/checkout";

async function agentDaemon(page: Page) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const openedSignInPages: string[] = [];
  let connections = 0;
  let activeConnection = "";
  let session: SessionSummary | undefined;
  let sequence = 0;
  let timeline: SessionEvent[] = [];
  let pendingRequests: PendingRequest[] = [];
  let loseNextReceipt = false;
  let loseCreateReceipt = false;
  let pickedDirectory: string | null = directory;
  let folderPicks = 0;
  let auth: ProviderAuthState = { status: "signed_in" };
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

  await page.exposeBinding("agentFixtureInvoke", async (_, command: string, args?: { frame?: string; url?: string }) => {
    if (command === "agent_connect") return { connectionId: activeConnection = String(++connections) };
    if (command === "agent_choose_directory") {
      folderPicks++;
      return pickedDirectory;
    }
    if (command === "agent_open_sign_in_page" && args?.url) {
      openedSignInPages.push(args.url);
      return;
    }
    if (command !== "agent_send" || !args?.frame) return;
    const { id, method, params } = JSON.parse(args.frame) as { id: number; method: string; params: Record<string, unknown> };
    calls.push({ method, params });
    const respond = (result: unknown) => send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    switch (method) {
      case "providers.list":
        return respond([{ id: "claude", name: "Claude", available: true, canSignIn: true },
          { id: "codex", name: "Codex", available: true }]);
      case "provider.auth":
        if (params.action === "start") auth = { status: "signing_in" };
        if (params.action === "cancel") auth = { status: "signed_out" };
        if (params.action === "code" && params.code === "fixture-code") auth = { status: "signed_in" };
        return respond(auth);
      case "provider.commands":
        return respond((params.provider ?? session?.provider) === "claude" ? [
          { id: "compact", name: "compact", description: "Reduce context", requiresSession: true },
          { id: "code-check", name: "code-check", description: "Check your project", argumentHint: "[file]" },
          { id: "login", name: "login", description: "Conflicting provider command" },
        ] : [
          { id: "codex-skill", name: "codex-skill", description: "Use a Codex skill", argumentHint: "[task]" },
        ]);
      case "sessions.list": return respond(session && !params.before ? [session] : []);
      case "session.create":
        session = { id: "saved-session", provider: String(params.provider), cwd: String(params.cwd),
          status: "idle", turnId: null, createdAt: startAt, updatedAt: startAt };
        if (loseCreateReceipt) {
          loseCreateReceipt = false;
          return send({ type: "closed" });
        }
        return respond(session);
      case "session.subscribe":
        return respond({ session, sequence, timeline, historyBefore: null, partialMessages: [], pendingRequests });
      case "session.send":
      case "session.command": {
        const clientMessageId = String(params.clientMessageId);
        const receipt = receipts.get(clientMessageId);
        if (receipt) return respond({ turnId: receipt });
        const turnId = `turn-${receipts.size + 1}`;
        receipts.set(clientMessageId, turnId);
        await emit({ type: "session.status", status: "running", turnId });
        const text = method === "session.command" ? `/${params.commandId} ${params.args}`.trim() : String(params.text);
        await emit({ type: "message.user", turnId, text });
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

  return {
    calls, emit, openedSignInPages, folderPicks: () => folderPicks,
    pickFolder: (value: string | null) => { pickedDirectory = value; },
    dropReceipt: () => { loseNextReceipt = true; },
    dropCreateReceipt: () => { loseCreateReceipt = true; },
    setAuth: (value: ProviderAuthState) => { auth = value; },
  };
}

async function selectProvider(page: Page, provider: string) {
  await page.getByRole("button", { name: /^Provider:/ }).click();
  await page.getByRole("menuitem", { name: provider, exact: true }).click();
}

function composer(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

function sendButton(page: Page) {
  return page.getByRole("button", { name: "Send", exact: true });
}

test("Claude sign-in from the first prompt keeps the draft until explicitly sent", async ({ page }) => {
  const daemon = await agentDaemon(page);
  daemon.setAuth({ status: "signed_out" });
  await page.goto("/");
  const message = composer(page);
  await message.fill("Keep this draft");
  await sendButton(page).click();
  const signInLabel = page.getByText("Sign in to Claude Code", { exact: true });
  await expect(signInLabel).toBeVisible();
  expect(daemon.folderPicks()).toBe(0);
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  const roundRadius = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--radius-round").trim());
  await expect(signIn).toHaveCSS("border-radius", roundRadius);
  await expect(signIn).toHaveCSS("padding-inline-start", "14px");
  await expect(signIn).toHaveCSS("padding-block-start", "5px");
  const [labelBounds, buttonBounds] = await Promise.all([signInLabel.boundingBox(), signIn.boundingBox()]);
  expect(Math.abs((labelBounds!.y + labelBounds!.height / 2) - (buttonBounds!.y + buttonBounds!.height / 2)))
    .toBeLessThanOrEqual(1);
  const card = page.locator(".agent-sign-in-card", { has: signIn });
  const cardBounds = (await card.boundingBox())!;
  const inset = cardBounds.x + cardBounds.width - buttonBounds!.x - buttonBounds!.width;
  expect(buttonBounds!.y - cardBounds.y).toBeCloseTo(inset);
  expect(cardBounds.y + cardBounds.height - buttonBounds!.y - buttonBounds!.height).toBeCloseTo(inset);
  const surfaceRadius = `${buttonBounds!.height / 2 + inset}px`;
  await expect(card).toHaveCSS("border-radius", surfaceRadius);
  await expect(page.locator(".agent-composer")).toHaveCSS("border-radius", surfaceRadius);
  await signIn.click();
  const dialog = page.getByRole("dialog", { name: "Sign in to Claude Code" });
  const heading = dialog.getByRole("heading");
  const loading = dialog.getByRole("status", { name: "Preparing sign-in" });
  await expect(dialog).toBeVisible();
  await expect(heading).toBeFocused();
  await expect(heading).toHaveCSS("text-align", "center");
  await expect(loading).toBeVisible();
  await expect(dialog.getByText("Finish signing in in your browser.")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
  await expect(dialog).toHaveCSS("border-radius", surfaceRadius);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => daemon.calls.filter(({ method, params }) =>
    method === "provider.auth" && params.action === "cancel").length).toBe(1);
  await expect(page.getByText("Sign in to Claude Code", { exact: true })).toBeVisible();
  await expect(message).toHaveValue("Keep this draft");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Browser didn’t open?", { exact: true })).toHaveCount(0);
  const pendingBounds = await dialog.boundingBox();
  const headingBounds = await heading.boundingBox();
  const footer = dialog.locator("footer");
  const footerBounds = await footer.boundingBox();
  const waveBounds = (await loading.boundingBox())!;
  expect(waveBounds.x + waveBounds.width / 2).toBeCloseTo(pendingBounds!.x + pendingBounds!.width / 2);
  const statusPolls = () => daemon.calls.filter(({ method, params }) =>
    method === "provider.auth" && params.action === "status").length;
  const previousPolls = statusPolls();
  const authUrl = "https://claude.com/cai/oauth/authorize?state=fixture";
  daemon.setAuth({ status: "signing_in", acceptsCode: true, browserUrl: authUrl });
  const code = dialog.getByLabel("Verification code");
  const verify = footer.getByRole("button", { name: "Verify", exact: true });
  const openPage = footer.getByRole("button", { name: "Open sign-in page" });
  await expect.poll(statusPolls).toBeGreaterThan(previousPolls);
  await expect(loading).toBeVisible();
  await expect(code).toBeHidden();
  await expect(openPage).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect(await dialog.boundingBox()).toEqual(pendingBounds);
  expect(await heading.boundingBox()).toEqual(headingBounds);
  expect(await footer.boundingBox()).toEqual(footerBounds);
  await expect(verify).toBeDisabled();
  const footerCenter = footerBounds!.x + footerBounds!.width / 2;
  expect((await openPage.boundingBox())!.x).toBeLessThan(footerCenter);
  expect((await verify.boundingBox())!.x).toBeGreaterThan(footerCenter);
  await openPage.click();
  await expect.poll(() => daemon.openedSignInPages).toEqual([authUrl]);
  await code.fill("fixture-code");
  const styles = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const accent = root.getPropertyValue("--accent").trim();
    const canvas = root.getPropertyValue("--canvas").trim();
    const probe = document.createElement("span");
    probe.style.cssText = `color:${canvas};background:${accent}`;
    document.body.append(probe);
    const computed = getComputedStyle(probe);
    const result = { accent: computed.backgroundColor, canvas: computed.color, radius: root.getPropertyValue("--radius-control").trim() };
    probe.remove();
    return result;
  });
  await expect(verify).toHaveCSS("background-color", styles.accent);
  await expect(verify).toHaveCSS("color", styles.canvas);
  await expect(verify).toHaveCSS("border-top-width", "0px");
  await expect(verify).toHaveCSS("border-radius", styles.radius);
  await expect(code).toHaveCSS("border-radius", styles.radius);
  await code.press("Enter");
  await expect(page.getByText("Signed in to Claude Code")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(daemon.calls.some(({ method }) => method === "session.create" || method === "session.send")).toBe(false);
  await message.press("Enter");
  const sent = page.getByRole("article", { name: "You" });
  await expect(sent).toHaveText("Keep this draft");
  await expect(sent).toHaveCSS("border-radius", surfaceRadius);
});

test("a signed-out turn renders one sign-in card and retries explicitly with a new receipt", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Keep the conversation");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Keep the conversation");
  daemon.setAuth({ status: "signed_out" });
  const diagnostic = "Not logged in · Please run /login";
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "synthetic", text: diagnostic,
    startSequence: 3, startedAt: startAt });
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "failed", error: diagnostic });
  await expect(page.getByText("Sign in to Claude Code", { exact: true })).toHaveCount(1);
  await expect(page.getByText(diagnostic)).toHaveCount(0);
  await expect(page.getByText("Turn failed", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Sign in to Claude Code" })).toBeVisible();
  daemon.setAuth({ status: "signed_in" });
  const retry = page.getByRole("button", { name: "Retry prompt" });
  await expect(retry).toBeVisible();
  expect(daemon.calls.filter(({ method }) => method === "session.send")).toHaveLength(1);
  await retry.click();
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(2);
  const sends = daemon.calls.filter(({ method }) => method === "session.send");
  expect(sends[0]?.params.clientMessageId).not.toBe(sends[1]?.params.clientMessageId);
  expect(sends[0]?.params.sessionId).toBe(sends[1]?.params.sessionId);
});

test("slash autocomplete switches providers, inserts options and dispatches command arguments", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Claude");
  await page.getByRole("button", { name: "Choose folder" }).click();
  const message = composer(page);
  await message.fill("/co");
  await expect(page.getByRole("option", { name: /code-check/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /compact/ })).toHaveCount(0);
  await message.fill("/log");
  await expect(page.getByRole("option", { name: /login/ })).toHaveCount(1);
  await message.press("Tab");
  await expect(message).toHaveValue("/login");
  await message.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Sign in to Claude Code" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await expect(message).toBeFocused();
  expect(daemon.calls.some(({ method }) => method === "session.create" || method === "session.send")).toBe(false);

  await selectProvider(page, "Codex");
  await message.fill("/co");
  await expect(page.getByRole("option", { name: /codex-skill/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /code-check/ })).toHaveCount(0);
  await message.press("Escape");
  await expect(page.getByRole("listbox", { name: "Slash commands" })).toHaveCount(0);
  await expect(message).toHaveValue("/co");
  await message.fill("/cod");
  await message.press("ArrowDown");
  await message.press("Enter");
  await expect(message).toHaveValue("/codex-skill ");
  expect(daemon.calls.some(({ method }) => method === "session.create")).toBe(false);
  await message.pressSequentially("triage tests");
  await message.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("/codex-skill triage tests");
  expect(daemon.calls.find(({ method }) => method === "session.command")?.params)
    .toMatchObject({ sessionId: "saved-session", commandId: "codex-skill", args: "triage tests" });
  expect(daemon.calls.some(({ method }) => method === "session.send")).toBe(false);
});

test("Agent is the only initial tab and the default for new tabs", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("tab")).toHaveText(["Agent"]);
  await expect(composer(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start session", exact: true })).toHaveCount(0);
  await expect(page.getByText("Open the unimux desktop app to connect to the agent daemon.")).toBeVisible();
  await composer(page).fill("An unsent message");
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("tab")).toHaveText(["Agent", "Agent"]);
  await expect(composer(page)).toHaveValue("");
  await page.getByRole("tab").first().click();
  await expect(composer(page)).toHaveValue("An unsent message");
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveText(["Agent"]);
});

test("the first send creates one session after folder confirmation and keeps the composer mounted", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const message = composer(page);
  await expect(message).toBeFocused();
  await selectProvider(page, "Codex");
  await message.fill("First prompt");
  expect(daemon.calls.some(({ method }) => method === "session.create")).toBe(false);
  daemon.pickFolder(null);
  await sendButton(page).click();
  await expect.poll(daemon.folderPicks).toBe(1);
  await expect(sendButton(page)).toBeEnabled();
  await expect(message).toHaveValue("First prompt");
  expect(daemon.calls.some(({ method }) => method === "session.create")).toBe(false);

  daemon.pickFolder(directory);
  const input = await message.elementHandle();
  await message.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("First prompt");
  await expect(message).toHaveValue("");
  expect(await message.evaluate((element, original) => element === original, input)).toBe(true);
  expect(daemon.calls.filter(({ method }) => method.startsWith("session.")).map(({ method }) => method))
    .toEqual(["session.create", "session.subscribe", "session.send"]);
  expect(daemon.calls.find(({ method }) => method === "session.create")?.params).toEqual({ provider: "codex", cwd: directory });
});

test("two panes follow one session, resolve a shared approval, stop, and restore after reload", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Explain the layout.");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Explain the layout.");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const second = page.getByRole("region", { name: "Agent", exact: true }).filter({ has: page.getByRole("button", { name: "Choose folder" }) });
  await second.getByRole("button", { name: "Recent sessions" }).click();
  await page.getByRole("dialog", { name: "Recent sessions" }).getByRole("button", { name: /Claude Code · running/ }).click();
  await expect(composer(page)).toHaveCount(2);
  await expect(page.getByText("Explain the layout.", { exact: true })).toHaveCount(2);
  expect(daemon.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(1);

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
  daemon.dropReceipt();
  await composer(page).fill("Only send this once");
  await sendButton(page).click();
  const retry = page.getByRole("button", { name: "Retry send" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText("Only send this once", { exact: true })).toHaveCount(1);
  expect(daemon.calls.filter(({ method }) => method === "session.create")).toHaveLength(1);
  const sends = daemon.calls.filter(({ method }) => method === "session.send");
  expect(sends).toHaveLength(2);
  expect(sends[1]?.params).toEqual(sends[0]?.params);

  await daemon.emit({ type: "session.status", status: "closed", turnId: null });
  const resume = page.getByRole("button", { name: "Resume session" });
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(resume).toHaveCount(0);
  expect(daemon.calls.filter(({ method }) => method === "session.reopen")).toHaveLength(1);
});

test("an unconfirmed create keeps the prompt and recovers in the same chat", async ({ page }) => {
  const daemon = await agentDaemon(page);
  daemon.dropCreateReceipt();
  await page.goto("/");
  await composer(page).fill("Keep this draft");
  await sendButton(page).click();
  await expect(page.getByRole("region", { name: "Agent", exact: true }).getByRole("alert"))
    .toContainText("Session creation is unconfirmed.");
  await expect(composer(page)).toHaveValue("Keep this draft");
  await expect(sendButton(page)).toBeDisabled();
  await page.getByRole("button", { name: "Recent sessions" }).click();
  await page.getByRole("dialog", { name: "Recent sessions" }).getByRole("button", { name: /Claude Code · idle/ }).click();
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(composer(page)).toHaveValue("Keep this draft");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Keep this draft");
  expect(daemon.calls.filter(({ method }) => method === "session.create")).toHaveLength(1);
  expect(daemon.calls.filter(({ method }) => method === "session.send")).toHaveLength(1);
});

test("Markdown and grouped tools fit a narrow split and streaming respects the reading position", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({ width: 600, height: 440 });
  await page.goto("/");
  await composer(page).fill("Show the result");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const original = page.getByRole("region", { name: "Agent", exact: true }).filter({ has: page.getByRole("article", { name: "You" }) });
  const transcript = original.getByRole("region", { name: "Conversation" });
  const composerBox = await original.locator(".agent-composer").boundingBox();
  expect(composerBox?.width).toBeLessThan(290);
  await expect(original.getByRole("button", { name: "Stop" })).toBeInViewport();

  await daemon.emit({ type: "tool.updated", turnId: "turn-1", itemId: "read", name: "Read", status: "completed", detail: "Read app.ts" });
  await daemon.emit({ type: "tool.updated", turnId: "turn-1", itemId: "search", name: "Search", status: "completed", detail: "Search complete" });
  const tools = original.getByRole("button", { name: "2 tool calls" });
  await expect(tools).toHaveAttribute("aria-expanded", "false");
  await tools.click();
  await expect(original.getByText("Read app.ts")).toBeVisible();
  const markdown = [
    "## Result", "",
    "**Strong text**", "",
    "```ts", "const result = 1;", "```", "",
    "| Name | Value |", "| --- | --- |", "| result | 1 |", "",
    "<script>ignored</script>", "",
    ...Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1}.\n`),
  ].join("\n");
  await daemon.emit({ type: "message.assistant", itemId: "result", turnId: "turn-1",
    startSequence: 5, startedAt: startAt, text: markdown });
  await expect(original.getByRole("heading", { name: "Result" })).toBeAttached();
  await expect(original.locator("strong")).toHaveText("Strong text");
  await expect(original.getByRole("button", { name: "Copy code" })).toBeAttached();
  await expect(original.getByRole("table")).toHaveCount(1);
  await expect(original.locator("script")).toHaveCount(0);

  await transcript.evaluate((element) => { element.scrollTop = 55; });
  const jump = original.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  const position = await transcript.evaluate((element) => element.scrollTop);
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "tail", delta: "A new streamed line." });
  await expect(original.getByText("A new streamed line.")).toBeAttached();
  expect(await transcript.evaluate((element) => element.scrollTop)).toBeCloseTo(position, 0);
  await jump.click();
  await expect(jump).toHaveCount(0);
});
