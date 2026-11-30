import { expect, test, type Page } from "@playwright/test";
import type { PendingRequest, QuotaWindow, ProviderAuthState, SessionEvent, SessionEventBody, SessionSummary } from "@unimux/agent-protocol";

import type { WorkspaceBoardState } from "../src/workspaces";
import { fromSnapshot, withEvent, withHistory } from "../src/agentClient/session";

const startAt = "2026-01-01T00:00:00.000Z";
const directory = "C:/checkout";

test("streaming deltas preserve history until the assistant message settles", () => {
  const base = { at: startAt, sessionId: "session", turnId: "turn" };
  let state = fromSnapshot({
    session: { id: "session", provider: "codex", cwd: directory, status: "running", turnId: "turn", createdAt: startAt, updatedAt: startAt },
    timeline: [], partialMessages: [], sequence: 1, pendingRequests: [], historyBefore: null,
  });
  const delta = { ...base, type: "message.delta" as const, itemId: "reply", delta: "x" };
  state = withEvent(state, { ...delta, sequence: 2 });
  state = withHistory(state, { timeline: [{ ...base, type: "message.user", text: "hello", sequence: 1 }], historyBefore: null });
  const rows = state.rows;
  for (let sequence = 3; sequence <= 100; sequence++) state = withEvent(state, { ...delta, sequence });
  expect(state.rows).toBe(rows);
  expect(state.partials.get(rows[1]!.id)).toBe("x".repeat(99));
  state = withEvent(state, { ...base, type: "message.assistant", itemId: "reply", sequence: 101, startSequence: 2,
    startedAt: startAt, text: "complete" });
  expect(state.partials.size).toBe(0);
  expect(state.rows.map(row => row.text)).toEqual(["hello", "complete"]);
});

async function agentDaemon(page: Page, options: { desktop?: boolean; detailsReady?: Promise<void>; singleQuota?: boolean; sendReceipt?: Promise<void> } = {}) {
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

  function usage(provider: string, windows: QuotaWindow[]) {
    return send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "provider.usage.changed",
      params: { provider, windows } }) });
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

  const workspaces = ["unimux", "Experiments"].map(name => ({ id: name.toLowerCase(), name }));
  const boards = new Map<string, WorkspaceBoardState>();
  let activeId = "unimux";
  let revision = 0;
  await page.exposeBinding("agentFixtureInvoke", async (_, command: string, args?: {
    frame?: string; url?: string; id?: string; patch?: { workspace?: { id: string; board: WorkspaceBoardState } };
  }) => {
    if (options.desktop && command.startsWith("desktop_")) {
      if (command === "desktop_workspaces") return workspaces;
      if (command === "desktop_save") {
        const board = args?.patch?.workspace;
        if (board) boards.set(board.id, board.board);
        return ++revision;
      }
      if (command === "desktop_open_workspace") activeId = args!.id!;
      if (command === "desktop_bootstrap" || command === "desktop_open_workspace") return {
        shell: { activeId, workspaces, sidebarVisible: true }, board: boards.get(activeId) ?? { windows: {} },
        revision, stagedGroup: null, staged: false,
      };
      return;
    }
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
        return respond([{ id: "claude", name: "Claude Code", available: true, canSignIn: true },
          { id: "codex", name: "Codex", available: true }]);
      case "provider.details":
        await options.detailsReady;
        return respond({ models: [{ id: params.provider === "claude" ? "sonnet" : "codex-test",
          name: params.provider === "claude" ? "Sonnet" : "Codex model", efforts: ["low", "high"], defaultEffort: "low",
          permissions: [{ id: "default", name: "Default permissions" }, { id: "auto", name: "Auto-review" }],
          speeds: [{ id: "normal", name: "Normal" }, params.provider === "codex" ?
            { id: "flex", name: "Flex" } : { id: "fast", name: "Fast" }], isDefault: true },
          ...(params.provider === "codex" ? [{ id: "codex-mini", name: "Codex mini", efforts: ["low"],
            defaultEffort: "low", speeds: [{ id: "normal", name: "Normal" }],
            permissions: [{ id: "default", name: "Default permissions" }] }] : [])],
          modes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan",
            ...(params.provider === "claude" && { permissionLabel: "Plan permissions" }) }] });
      case "provider.usage.watch":
        if (params.enabled) {
          await options.detailsReady;
          await usage(String(params.provider), options.singleQuota ? [{ label: "Weekly", used: 28 }] :
            [{ label: "Session", used: 8 }, { label: "Weekly", used: 28 }]);
        }
        return respond(null);
      case "session.configure":
        session = { ...session!, ...params.settings as object };
        await emit({ type: "session.settings", settings: params.settings as object });
        return respond(session);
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
        session ??= { ...params, id: String(params.sessionId), provider: String(params.provider), cwd: String(params.cwd),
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
        await options.sendReceipt;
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

  await page.addInitScript((desktop) => {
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
        window: { getCurrentWindow: () => ({ label: "test-window", setTitle: async () => {} }) },
        ...(desktop && { event: { listen: async () => () => {} } }),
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
  }, !!options.desktop);

  return {
    calls, emit, usage, openedSignInPages, folderPicks: () => folderPicks,
    pickFolder: (value: string | null) => { pickedDirectory = value; },
    dropReceipt: () => { loseNextReceipt = true; },
    dropCreateReceipt: () => { loseCreateReceipt = true; },
    setAuth: (value: ProviderAuthState) => { auth = value; },
  };
}

async function selectProvider(page: Page, provider: string, effort = "Low") {
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("menuitemradio", { name: provider === "Claude" ? "Sonnet" : "Codex model", exact: true }).click();
  await page.getByRole("dialog", { name: "Effort" }).getByRole("menuitemradio", { name: effort, exact: true }).click();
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
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.goto("/");
  const message = composer(page);
  await message.fill("Keep this draft");
  await expect(sendButton(page)).toBeDisabled();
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
  await page.clock.pauseAt(new Date("2026-01-01T01:00:00Z"));
  const previousPolls = statusPolls();
  const authUrl = "https://claude.com/cai/oauth/authorize?state=fixture";
  daemon.setAuth({ status: "signing_in", acceptsCode: true, browserUrl: authUrl });
  const code = dialog.getByLabel("Verification code");
  const verify = footer.getByRole("button", { name: "Verify", exact: true });
  const openPage = footer.getByRole("button", { name: "Open sign-in page" });
  await page.clock.runFor(1000);
  await expect.poll(statusPolls).toBeGreaterThan(previousPolls);
  await expect(loading).toBeVisible();
  await expect(code).toBeHidden();
  await page.clock.resume();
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
  await expect(sendButton(page)).toBeEnabled();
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
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "failed",
    errorCode: "authentication_required", error: diagnostic });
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
  await composer(page).fill("/folder");
  await composer(page).press("Enter");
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
    .toMatchObject({ sessionId: daemon.calls.find(c => c.method === "session.create")?.params.sessionId, commandId: "codex-skill", args: "triage tests" });
  expect(daemon.calls.some(({ method }) => method === "session.send")).toBe(false);
});

test("provider selection filters drafts, while an existing chat keeps its provider and shares settings", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex", "High");
  const pick = async (field: string, choice: string) => {
    await page.getByRole("button", { name: new RegExp("^" + field + ":") }).click();
    await page.getByRole("menuitemradio", { name: choice, exact: true }).click();
  };
  await pick("Speed", "Flex");
  await pick("Permissions", "Auto-review");
  await pick("Mode", "Plan");
  await composer(page).fill("First turn");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  expect(daemon.calls.find(c => c.method === "session.create")?.params).toMatchObject({
    provider: "codex", model: "codex-test", effort: "high", speed: "flex", permissions: "auto", agentMode: "plan" });
  await page.getByRole("button", { name: "Select providers" }).click();
  const codex = page.getByRole("menuitemcheckbox", { name: "Codex", exact: true });
  await codex.click();
  await expect(codex).not.toBeChecked();
  await codex.press("Escape");
  await expect(page.getByRole("progressbar", { name: "Codex Weekly usage" })).toHaveCount(0);
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.getByRole("menuitemradio", { name: "Sonnet" })).toHaveCount(0);
  await page.getByRole("menuitemradio", { name: "Codex mini" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Low", exact: true })).toBeChecked();
  await expect(page.getByRole("menuitemradio", { name: "High", exact: true })).toHaveCount(0);
  expect(daemon.calls.filter(c => c.method === "session.configure")).toHaveLength(0);
  await page.getByRole("menuitemradio", { name: "Low", exact: true }).click();
  await expect(page.getByRole("button", { name: "Model: Codex mini Low" })).toBeVisible();
  expect(daemon.calls.filter(c => c.method === "session.configure")).toHaveLength(1);
  await expect(page.getByRole("button", { name: "Speed: Normal" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Permissions: Default permissions" })).toBeVisible();
  await pick("Mode", "Agent");
  await expect(page.getByRole("button", { name: "Mode: Agent" })).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("button", { name: "Model: Sonnet High" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("progressbar", { name: "Codex Weekly usage" })).toHaveCount(0);
});

test("Claude Plan owns permissions and leaving it restores the draft's choice", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Claude");
  await page.getByRole("button", { name: /^Permissions:/ }).click();
  await page.getByRole("menuitemradio", { name: "Auto-review" }).click();
  await page.getByRole("button", { name: "Mode: Agent" }).click();
  await page.getByRole("menuitemradio", { name: "Plan" }).click();
  await expect(page.getByRole("button", { name: "Permissions: Plan permissions" })).toBeDisabled();
  await page.getByRole("button", { name: "Mode: Plan" }).click();
  await page.getByRole("menuitemradio", { name: "Agent" }).click();
  await expect(page.getByRole("button", { name: "Permissions: Auto-review" })).toBeEnabled();
});

test("the model picker shows only a message when no providers are selected", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Select providers" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Claude Code" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Codex" }).click();
  await page.keyboard.press("Escape");

  const trigger = page.getByRole("button", { name: /^Model:/ });
  await trigger.click();
  const picker = page.getByRole("dialog", { name: "Model", exact: true });
  await expect(picker).toHaveText("No providers selected");
  await expect(picker.getByRole("button")).toHaveCount(0);
  await expect(picker.getByRole("textbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("the sidebar renders pushed usage and releases its watch when hidden", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const weekly = page.getByRole("progressbar", { name: "Claude Code Weekly usage" });
  await expect(weekly).toHaveAttribute("value", "28");
  await daemon.usage("claude", [{ label: "Weekly", used: 37 }]);
  await expect(weekly).toHaveAttribute("value", "37");
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  const watches = () => daemon.calls.filter(c => c.method === "provider.usage.watch" && c.params.provider === "claude");
  await expect.poll(() => watches().at(-1)?.params.enabled).toBe(false);
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await expect(weekly).toHaveAttribute("value", "28");
  expect(watches().at(-1)?.params.enabled).toBe(true);
});

test("sidebar provider row keeps its height across loading, one quota and sign-in", async ({ page }) => {
  const details = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { detailsReady: details.promise, singleQuota: true });
  await page.goto("/");
  const row = page.getByRole("region", { name: "Claude Code", exact: true });
  await expect(row.getByText("Loading…")).toBeVisible();
  const height = await row.evaluate(el => el.getBoundingClientRect().height);
  details.resolve();
  await expect(row.getByRole("progressbar", { name: "Claude Code Weekly usage" })).toBeVisible();
  expect(await row.evaluate(el => el.getBoundingClientRect().height)).toBe(height);

  daemon.setAuth({ status: "signed_out" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const signIn = row.getByRole("button", { name: "Sign in to Claude Code" });
  await expect(signIn).toBeVisible();
  expect(await row.evaluate(el => el.getBoundingClientRect().height)).toBe(height);
  expect(await signIn.evaluate(el => el.getBoundingClientRect().right)).toBe(
    await row.locator(".provider-readout").evaluate(el => el.getBoundingClientRect().right));
  await expect(signIn).toHaveCSS("font-weight", "400");
});

test("provider rows stack quota windows beside one icon and model browsing can be cancelled", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  const claude = page.getByRole("region", { name: "Claude Code", exact: true });
  const session = claude.getByRole("progressbar", { name: "Claude Code Session usage" });
  const week = claude.getByRole("progressbar", { name: "Claude Code Weekly usage" });
  await expect(week).toBeVisible();
  const icon = claude.locator(".provider-icon");
  await expect(icon).toHaveCount(1);
  const [mark, first, second] = await Promise.all([icon.boundingBox(), session.boundingBox(), week.boundingBox()]);
  expect(mark!.x + mark!.width).toBeLessThan(first!.x);
  expect(first!.x).toBe(second!.x);
  expect(first!.y).toBeLessThan(second!.y);
  await expect(page.getByRole("region", { name: "Codex", exact: true })).toHaveCSS("border-top-width", "1px");

  const trigger = page.getByRole("button", { name: "Model: Sonnet Low" });
  await expect(trigger.locator(".provider-icon")).toHaveCSS("mask-image", await icon.evaluate(e => getComputedStyle(e).maskImage));
  await trigger.click();
  await page.getByRole("textbox", { name: "Search model" }).fill("Codex mini");
  await page.getByRole("menuitemradio", { name: "Codex mini" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Low" })).toBeFocused();
  await page.getByRole("button", { name: "Back to models" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Sonnet" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Codex model" }).click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await selectProvider(page, "Codex", "High");
  const pickerIcon = page.getByRole("button", { name: "Model: Codex model High" }).locator(".provider-icon");
  const sidebarIcon = page.getByRole("region", { name: "Codex", exact: true }).locator(".provider-icon");
  await expect(pickerIcon).toHaveAttribute("data-provider", "codex");
  await expect(pickerIcon).toHaveCSS("mask-image", await sidebarIcon.evaluate(e => getComputedStyle(e).maskImage));
});

test("draft launch settings override last use, and provider selection syncs across windows", async ({ page, context }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.evaluate(() => localStorage.setItem("unimux.lastModel", JSON.stringify({
    provider: "claude", model: "sonnet", effort: "high" })));
  await page.reload();
  await expect(page.getByRole("button", { name: "Model: Codex model Low" })).toBeVisible();
  const other = await context.newPage();
  await agentDaemon(other);
  await other.goto("/");
  await page.getByRole("button", { name: "Select providers" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Claude Code" }).click();
  await other.getByRole("button", { name: "Select providers" }).click();
  await expect(other.getByRole("menuitemcheckbox", { name: "Claude Code" })).not.toBeChecked();
  expect(daemon.calls.some(c => c.method === "session.create")).toBe(false);
  await other.close();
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

test("clicking an inactive composer focuses it and its placeholder stays visible until typing", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const form = page.locator(".agent-composer").first();
  const input = form.getByRole("textbox", { name: "Message" });
  const showsPlaceholder = () => input.evaluate(el =>
    el.matches(":placeholder-shown") && Number(getComputedStyle(el, "::placeholder").opacity) > 0);

  await form.click({ position: { x: 36, y: 3 } });
  await expect(input).toBeFocused();
  await expect.poll(showsPlaceholder).toBe(true);
  await page.keyboard.type("Hello");
  await expect(input).toHaveValue("Hello");
  await expect.poll(showsPlaceholder).toBe(false);
  await expect(composer(page).last()).toHaveValue("");
  await input.fill("");
  await expect.poll(showsPlaceholder).toBe(true);
  await page.getByRole("tab", { name: "Agent" }).last().click();
  await expect(input).not.toBeFocused();
  await expect.poll(showsPlaceholder).toBe(true);
});

test("the active agent pane routes typing to its composer and keeps its blue border while reading", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const left = page.getByRole("region", { name: "Agent", exact: true }).first();
  const right = page.getByRole("region", { name: "Agent", exact: true }).last();
  const transcript = left.getByRole("region", { name: "Conversation" });
  const input = left.getByRole("textbox", { name: "Message" });
  await transcript.click();
  await page.keyboard.press("ArrowDown");
  await expect(transcript).toBeFocused();
  await expect(transcript).toHaveCSS("outline-style", "none");
  const accent = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(left.locator("form.agent-composer")).toHaveCSS("border-top-color", accent);
  await expect(right.locator("form.agent-composer")).not.toHaveCSS("border-top-color", accent);
  await page.keyboard.type("Hello");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Hello");
  await page.getByRole("tab", { name: "Agent" }).last().click();
  await page.keyboard.type("/");
  await expect(right.getByRole("textbox", { name: "Message" })).toHaveValue("/");
  await expect(input).toHaveValue("Hello");
});

test("text selection stays in the active conversation or the field being edited", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const shortcut = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta+a" : "Control+a");
  const selected = () => page.evaluate(() => window.getSelection()?.toString().trim());
  const prompt = composer(page);
  await prompt.fill("First message");
  await expect(sendButton(page)).toBeEnabled();
  await prompt.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("First message");
  await daemon.emit({ type: "message.assistant", itemId: "reply", turnId: "turn-1", startSequence: 3, startedAt: startAt, text: "Second message" });
  const reply = page.getByRole("article", { name: "Assistant" }).locator(".agent-markdown p");
  await expect(reply).toBeVisible();
  await reply.dblclick({ position: { x: 6, y: 6 } });
  await expect.poll(selected).toBe("Second");
  await reply.click({ button: "right", position: { x: 6, y: 6 } });
  await expect.poll(selected).toBe("Second");
  const textBounds = await reply.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { left, right, y: top + height / 2 };
  });
  await page.keyboard.down("Shift");
  await page.mouse.click(textBounds.right - 1, textBounds.y);
  await page.keyboard.up("Shift");
  await expect.poll(selected).toBe("Second message");
  await page.mouse.move(textBounds.left + 1, textBounds.y);
  await page.mouse.down();
  await page.mouse.move(textBounds.right - 1, textBounds.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(selected).toBe("Second message");
  // The shell must clear the old range even if the control consumes its mouse event.
  const sidebarToggle = page.getByRole("button", { name: "Hide sidebar" });
  await sidebarToggle.evaluate(el => el.addEventListener("mousedown", e => e.preventDefault(), { once: true }));
  await sidebarToggle.click();
  await expect.poll(selected).toBe("");
  await page.getByRole("button", { name: "Show sidebar" }).click();
  const conversation = page.getByRole("region", { name: "Conversation" });
  await conversation.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Second message$/);
  await prompt.fill("editable draft");
  await prompt.press(shortcut);
  expect(await prompt.evaluate(el => {
    const field = el as HTMLTextAreaElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  })).toBe("editable draft");
  await prompt.fill("");
  await prompt.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Second message$/);

  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const tabs = page.getByRole("tab", { name: "Agent" });
  await tabs.last().click();
  await page.keyboard.press(shortcut);
  expect(await selected()).toBe("");
  await tabs.first().click();
  await page.keyboard.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Second message$/);

  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(selected).toBe("");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.keyboard.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Second message$/);

  await reply.click();
  await expect.poll(selected).toBe("");
  const workspace = page.locator(".workspace-link").first();
  await workspace.dblclick();
  await workspace.press(shortcut);
  expect(await selected()).toBe("");
  const bounds = (await workspace.boundingBox())!;
  const dragStarted = await workspace.evaluateHandle(el => {
    const events = { count: 0 };
    el.addEventListener("dragstart", () => events.count++);
    return events;
  });
  await page.mouse.move(bounds.x + 32, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 4, bounds.y + bounds.height / 2, { steps: 6 });
  await page.mouse.up();
  expect(await selected()).toBe("");
  expect(await dragStarted.jsonValue()).toEqual({ count: 0 });
});

test("a full-length unsent draft survives reload before the first send", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const message = composer(page);
  const limit = await message.evaluate(el => (el as HTMLTextAreaElement).maxLength);
  const draft = "  First line\n".padEnd(limit, "éclair ");
  await message.fill(draft);
  await selectProvider(page, "Codex");
  await page.reload();
  await expect(message).toHaveValue(draft);
  await expect(page.getByRole("button", { name: "Model: Codex model Low" })).toBeVisible();
  expect(daemon.calls.some(c => c.method === "session.create")).toBe(false);
});

test("a late send receipt preserves a newer draft across reload", async ({ page }) => {
  const receipt = Promise.withResolvers<void>();
  await agentDaemon(page, { sendReceipt: receipt.promise });
  await page.goto("/");
  const message = composer(page);
  await message.fill("First prompt");
  await expect(sendButton(page)).toBeEnabled();
  await message.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("First prompt");
  await message.fill("A follow-up");
  receipt.resolve();
  await expect(page.getByRole("button", { name: /^Model:/ })).toBeEnabled();
  await page.reload();
  await expect(message).toHaveValue("A follow-up");
});

test("a desktop workspace switch drains the send receipt and preserves newer edits", async ({ page }) => {
  const receipt = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { desktop: true, sendReceipt: receipt.promise });
  await page.goto("/");
  await composer(page).fill("Original");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Original");
  await composer(page).fill("Next draft");
  await page.getByRole("button", { name: "Experiments", exact: true }).click();
  await expect(page.locator(".app")).toHaveAttribute("inert", "");
  await expect(page.getByRole("heading", { name: "unimux", exact: true })).toBeVisible();
  receipt.resolve();
  await expect(page.getByRole("heading", { name: "Experiments" })).toBeVisible();
  await page.getByRole("button", { name: "unimux", exact: true }).click();
  await expect(composer(page)).toHaveValue("Next draft");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Original");
  await expect(page.getByRole("button", { name: "Retry send" })).toHaveCount(0);
  expect(daemon.calls.filter(c => c.method === "session.send")).toHaveLength(1);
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
  expect(daemon.calls.find(({ method }) => method === "session.create")?.params).toMatchObject({ provider: "codex", cwd: directory, model: "codex-test", effort: "low" });
  await page.reload();
  await expect(message).toHaveValue("");
});

test("two panes follow one session, resolve a shared approval, stop, and restore after reload", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Explain the layout.");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Explain the layout.");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const second = composer(page).last();
  await second.fill("/resume");
  await second.press("Enter");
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
  await composer(page).first().fill("First pane draft");
  await second.fill("Second pane draft");
  await page.reload();
  await expect(page.getByText("A shared answer.", { exact: true })).toHaveCount(2);
  await expect(composer(page).first()).toHaveValue("First pane draft");
  await expect(second).toHaveValue("Second pane draft");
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
  await page.reload();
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
  await expect(page.getByRole("button", { name: "Retry send" })).toBeEnabled();
  await page.reload();
  await page.getByRole("button", { name: "Retry send" }).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Keep this draft");
  const creates = daemon.calls.filter(c => c.method === "session.create");
  expect(creates).toHaveLength(2);
  expect(creates[1]?.params).toEqual(creates[0]?.params);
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
