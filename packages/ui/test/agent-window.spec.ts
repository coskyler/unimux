import { expect, test, type Page } from "@playwright/test";
import { projectConversation } from "@unimux/agent-protocol";
import type { Attachment, InteractionResponse, QueuedMessage, PendingRequest, QuotaWindow, ProviderAuthState, SessionEvent, SessionEventBody, SessionSummary } from "@unimux/agent-protocol";

import type { WorkspaceBoardState } from "../src/workspaces";
import { fromSnapshot, withEvent, withHistory } from "../src/agentClient/session";
import { projectTimeline, isActivity } from "../src/windows/agent/timelineModel";

const startAt = "2026-01-01T00:00:00.000Z";
const directory = "C:/checkout";
const homeDirectory = "C:/Users/unimux";

test("streaming deltas preserve history until the assistant message settles", () => {
  const base = { at: startAt, sessionId: "session", turnId: "turn" };
  let state = fromSnapshot({
    session: { id: "session", provider: "codex", cwd: directory, status: "running", turnId: "turn", createdAt: startAt, updatedAt: startAt },
    timeline: [], sequence: 1, pendingRequests: [], historyBefore: null,
  });
  const delta = { ...base, type: "message.delta" as const, itemId: "reply", delta: "x" };
  state = withEvent(state, { ...delta, sequence: 2 });
  state = withHistory(state, { timeline: projectConversation([{ ...base, type: "message.user", text: "hello", sequence: 1 }]), historyBefore: null });
  const items = state.items;
  for (let sequence = 3; sequence <= 100; sequence++) state = withEvent(state, { ...delta, sequence });
  expect(state.items[0]).toBe(items[0]);
  expect(state.items[1]).toMatchObject({text:"x".repeat(99),streaming:true});
  state = withEvent(state, { ...base, type: "message.assistant", itemId: "reply", sequence: 101, startSequence: 2,
    startedAt: startAt, text: "complete" });
  expect(state.items.some(item=>item.type === "message.assistant" && item.streaming)).toBe(false);
  expect(state.items.map(item => item.type === "message.user" || item.type === "message.assistant" ? item.text : null)).toEqual(["hello", "complete"]);
});

test("activity snapshots merge with paginated history and preserve authoritative stopping state", () => {
  const session: SessionSummary = { id: "session", provider: "codex", cwd: directory, status: "running", turnId: "turn",
    createdAt: startAt, updatedAt: startAt };
  const base = { sessionId: "session", turnId: "turn", at: startAt };
  const activity = { ...base, type: "tool.updated" as const, itemId: "read", name: "Read", category: "read" as const,
    paths: ["app.ts"], status: "running" as const, startSequence: 2, sequence: 2 };
  let state = fromSnapshot({ session, sequence: 5, timeline: projectConversation([{ ...activity, sequence: 5, output: "latest output" }]), historyBefore: 2, pendingRequests: [],
    activeTurn: { id: "turn", startedAt: startAt, phase: "running" } });
  state = withHistory(state, { timeline: projectConversation([activity]), historyBefore: null });
  expect(state.items).toHaveLength(1);
  expect(state.items[0]).toMatchObject({output:"latest output"});
  expect(projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries.find(entry=>entry.kind === "work")?.label).toBe("Reading app.ts");
  state = withEvent(state, { ...base, type: "request.opened", sequence: 6, request: {
    id: "background", turnId: null, kind: "approval", title: "Background request", choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }],
  } });
  expect(projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries.find(entry=>entry.kind === "work")?.label).toBe("Reading app.ts");
  state = withEvent(state, { ...base, type: "turn.phase", phase: "stopping", startedAt: startAt, sequence: 7 });
  expect(projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries.find(entry=>entry.kind === "work")?.label).toBe("Stopping");
  state = withEvent(state, { ...activity, status: "completed", sequence: 8 });
  const expanded = projectTimeline(state,new Set(["work:turn"]),{live:true,stopping:false,sending:false});
  expect(expanded.entries.filter(entry=>entry.kind === "item" && isActivity(entry.item)).map(entry=>entry.kind === "item" && isActivity(entry.item) && entry.item.status)).toEqual(["completed"]);
});

test("work duration uses the first final response start, excludes partial answers, and survives settlement", () => {
  const session: SessionSummary = { id: "session", provider: "codex", cwd: directory, status: "running", turnId: "turn",
    createdAt: startAt, updatedAt: startAt };
  const base = { sessionId: "session", turnId: "turn", at: startAt };
  const at = (seconds: number) => new Date(Date.parse(startAt) + seconds * 1000).toISOString();
  let state = fromSnapshot({ session, sequence: 0, timeline: [], historyBefore: null, pendingRequests: [],
    activeTurn: { id: "turn", startedAt: startAt, phase: "running" } });
  state = withEvent(state, { ...base, type: "message.user", sequence: 1, text: "Go" });
  state = withEvent(state, { ...base, type: "message.delta", sequence: 2, itemId: "partial", phase: "partial", delta: "An interim answer", at: at(10) });
  expect(projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries.find(entry=>entry.kind === "work")?.label).toBe("Responding");
  state = withEvent(state, { ...base, type: "message.assistant", sequence: 3, itemId: "partial", phase: "partial", startSequence: 2, startedAt: at(10), text: "Interim" });
  state = withEvent(state, { ...base, type: "message.delta", sequence: 4, itemId: "final", phase: "final", delta: "Final answer", at: at(24) });
  let entries = projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries;
  expect(entries.map(entry => entry.kind === "work" ? entry.label : "text" in entry.item ? entry.item.text : null)).toEqual(["Go", "Interim", "Worked for 24s", "Final answer"]);
  state = withEvent(state, { ...base, type: "message.assistant", sequence: 5, itemId: "final", phase: "final", startSequence: 4, startedAt: at(24), text: "Final answer" });
  state = withEvent(state, { ...base, type: "message.delta", sequence: 6, itemId: "final2", phase: "final", delta: "More", at: at(30) });
  state = withEvent(state, { ...base, type: "session.status", sequence: 7, status: "idle", outcome: "completed", startedAt: startAt, at: at(40) });
  entries = projectTimeline(state,new Set(),{live:true,stopping:false,sending:false}).entries;
  expect(entries.filter(entry => entry.kind === "work").map(entry => entry.label)).toEqual(["Worked for 24s"]);
  const stopped = withEvent(state, { ...base, type: "session.status", sequence: 8, status: "idle", outcome: "interrupted", startedAt: startAt, at: at(41) });
  expect(projectTimeline(stopped,new Set(),{live:true,stopping:false,sending:false}).entries.find(entry=>entry.kind === "work")?.label).toBe("Stopped after 40s");
});

async function agentDaemon(page: Page, options: { desktop?: boolean; detailsReady?: Promise<void>; singleQuota?: boolean; sendReceipt?: Promise<void>; responseReady?: Promise<void>; parity?: boolean } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const openedSignInPages: string[] = [];
  const openedLinks: string[] = [];
  let connections = 0;
  let activeConnection = "";
  let session: SessionSummary | undefined;
  let sequence = 0;
  let timeline: SessionEvent[] = [];
  let pendingRequests: PendingRequest[] = [];
  let queued: QueuedMessage[] = [];
  const attachment: Attachment = { id: "a".repeat(64), name: "diagram.png", mimeType: "image/png", size: 80 };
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

  async function emit(body: SessionEventBody, at = startAt) {
    if (!session) throw new Error("Missing fixture session");
    const event: SessionEvent = { ...body, sessionId: session.id, sequence: ++sequence, at };
    if (body.type === "session.status") {
      session = { ...session, status: body.status, turnId: body.status === "idle" || body.status === "closed" ? null : body.turnId };
    }
    if (body.type === "queue.changed") queued = body.queued;
    if (body.type === "request.opened") pendingRequests = [...pendingRequests, body.request];
    if (body.type === "request.closed") pendingRequests = pendingRequests.filter((item) => item.id !== body.requestId);
    timeline = [...timeline, event];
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
    if (command === "agent_home_directory") return homeDirectory;
    if (command === "agent_connect") return { connectionId: activeConnection = String(++connections) };
    if (command === "agent_choose_attachments" && options.parity) return ["C:/diagram.png"];
    if (command === "agent_choose_directory") {
      folderPicks++;
      return pickedDirectory;
    }
    if (command === "agent_open_external_link" && args?.url) {
      openedLinks.push(args.url);
      return;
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
        return respond({ ...(options.parity && { capabilities: { steer: true, attachmentMimeTypes: ["image/png"] } }), models: [{ id: params.provider === "claude" ? "sonnet" : "codex-test",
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
        return respond({ session, sequence, timeline: projectConversation(timeline), historyBefore: null, pendingRequests, queued,
          activeTurn: session?.turnId ? {id:session.turnId,startedAt: startAt,phase:"running"} : undefined });
      case "attachment.stage": return respond(attachment);
      case "attachment.read": return respond({data:params.attachmentId === "b".repeat(64) ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=" : btoa("x".repeat(80))});
      case "session.queue.remove":
        await emit({ type: "queue.changed", queued: queued.filter(item => item.clientMessageId !== params.clientMessageId) });
        return respond(null);
      case "session.send":
      case "session.command": {
        const clientMessageId = String(params.clientMessageId);
        const receipt = receipts.get(clientMessageId);
        if (receipt) return respond({ turnId: receipt });
        const turnId = params.delivery === "steer" && session?.turnId ? session.turnId : `turn-${receipts.size + 1}`;
        receipts.set(clientMessageId, turnId);
        if (params.delivery === "queue" && session?.turnId) {
          await emit({ type: "queue.changed", queued: [...queued, { clientMessageId, turnId, text: String(params.text), attachments: params.attachments as Attachment[] | undefined }] });
          return respond({ turnId });
        }
        if (params.delivery === "steer") {
          await emit({ type: "message.user", turnId, text: String(params.text), clientMessageId, steering: { status: "pending" } });
          await emit({ type: "message.delivery", turnId, clientMessageId, steering: { status: "accepted" } });
          return respond({ turnId });
        }
        await emit({ type: "session.status", status: "running", turnId });
        const text = method === "session.command" ? `/${params.commandId} ${params.args}`.trim() : String(params.text);
        await emit({ type: "message.user", turnId, text, ...(options.parity && { clientMessageId, attachments: params.attachments as Attachment[] | undefined }) });
        if (loseNextReceipt) {
          loseNextReceipt = false;
          return send({ type: "closed" });
        }
        await options.sendReceipt;
        return respond({ turnId });
      }
      case "session.respond": {
        const request = pendingRequests.find(request=>request.id===params.requestId);
        const response = params.response as InteractionResponse;
        await options.responseReady;
        await emit({ type: "request.closed", requestId: String(params.requestId), resolution:"cancel" in response ? {status:"cancelled"} : {status:"answered",response} });
        if (request?.responseMode !== "message") await emit({ type: "session.status", status: "running", turnId: session!.turnId });
        return respond(null);
      }
      case "session.interrupt":
        for (const request of pendingRequests.filter(request => request.turnId === String(params.turnId))) {
          await emit({ type: "request.closed", requestId: request.id });
        }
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
    calls, emit, usage, openedSignInPages, openedLinks, folderPicks: () => folderPicks,
    disconnect: () => send({ type: "closed" }),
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
  await expect.poll(selected).toMatch(/^First message\s+Worked for 0s\s+Second message$/);
  await prompt.fill("editable draft");
  await prompt.press(shortcut);
  expect(await prompt.evaluate(el => {
    const field = el as HTMLTextAreaElement;
    return field.value.slice(field.selectionStart, field.selectionEnd);
  })).toBe("editable draft");
  await prompt.fill("");
  await prompt.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Worked for 0s\s+Second message$/);

  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const tabs = page.getByRole("tab", { name: "Agent" });
  await tabs.last().click();
  await page.keyboard.press(shortcut);
  expect(await selected()).toBe("");
  await tabs.first().click();
  await page.keyboard.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Worked for 0s\s+Second message$/);

  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(selected).toBe("");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.keyboard.press(shortcut);
  await expect.poll(selected).toMatch(/^First message\s+Worked for 0s\s+Second message$/);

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

test("the composer folder selector shows the selected project and stays fixed after sending", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const folder = page.getByRole("button", { name: "Folder: ~", exact: true });
  await expect(folder).toBeEnabled();
  await expect(folder).toHaveText("~");
  daemon.pickFolder(null);
  await folder.click();
  await expect(folder).toBeEnabled();
  await expect(folder).toHaveText("~");
  daemon.pickFolder(directory);
  await folder.click();
  const selected = page.getByRole("button", { name: "Folder: checkout" });
  await expect(selected).toHaveText("checkout");
  await expect(selected).toHaveAttribute("title", "checkout");
  const tools = page.locator(".agent-composer-tools");
  await expect(tools.locator(":scope > :nth-last-child(2)")).toHaveClass(/agent-folder/);
  const send = sendButton(page);
  await expect(tools.locator(":scope > :last-child")).toHaveClass(/agent-send-button/);
  await expect(send).toHaveCSS("border-radius", "9999px");
  const bounds = (await send.boundingBox())!;
  expect(bounds.width).toBe(bounds.height);
  await page.reload();
  await expect(selected).toBeEnabled();
  await composer(page).fill("Use this folder");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Use this folder");
  await expect(selected).toBeDisabled();
  expect(daemon.folderPicks()).toBe(2);
  expect(daemon.calls.find(({ method }) => method === "session.create")?.params.cwd).toBe(directory);
  await page.reload();
  await expect(selected).toHaveText("checkout");
  await expect(selected).toBeDisabled();
});

test("the first send uses the home folder without prompting and keeps the composer mounted", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const message = composer(page);
  await expect(message).toBeFocused();
  await selectProvider(page, "Codex");
  await message.fill("First prompt");
  expect(daemon.calls.some(({ method }) => method === "session.create")).toBe(false);
  await expect(page.getByRole("button", { name: "Folder: ~" })).toBeEnabled();
  daemon.pickFolder(null);
  const input = await message.elementHandle();
  await message.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("First prompt");
  await expect(message).toHaveValue("");
  expect(await message.evaluate((element, original) => element === original, input)).toBe(true);
  expect(daemon.calls.filter(({ method }) => method.startsWith("session.")).map(({ method }) => method))
    .toEqual(["session.create", "session.subscribe", "session.send"]);
  expect(daemon.calls.find(({ method }) => method === "session.create")?.params).toMatchObject({ provider: "codex", cwd: homeDirectory, model: "codex-test", effort: "low" });
  expect(daemon.folderPicks()).toBe(0);
  await expect(page.getByRole("button", { name: "Folder: ~" })).toBeDisabled();
  await page.reload();
  await expect(message).toHaveValue("");
});

test("two panes follow one session, resolve a shared approval, stop, and restore after reload", async ({ page }) => {
  const responseReady = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page,{responseReady:responseReady.promise});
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
    kind: "approval", id: "approval-1", turnId: "turn-1", title: "Read the project", detail: { kind: "tool", tool: "Read", input: JSON.stringify({ path: "app.ts" }) },
    choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }],
  } });
  await expect(page.getByRole("region", { name: "Approval request" })).toHaveCount(2);
  await page.getByRole("button", { name: "Approve once" }).last().click();
  const submitting = page.getByRole("button", { name: "Approving…" });
  await expect(submitting).toHaveCount(2);
  await expect(submitting.first()).toBeDisabled();
  await expect(submitting.last()).toBeDisabled();
  await page.locator('.agent-work-summary > button').first().click();
  await expect(submitting).toHaveCount(2);
  expect(daemon.calls.filter(call=>call.method === "session.respond")).toHaveLength(1);
  // Return to the collapsed state so resolved rows are hidden.
  await page.locator('.agent-work-summary > button').first().click();
  responseReady.resolve();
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
  await expect(page.getByText("Stopped", { exact: true })).toHaveCount(2);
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

test("successful completion marks only an unfocused pane unread and focus plays one cmux pulse", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("First prompt");
  await sendButton(page).click();
  const original = page.locator(".window-host").filter({ has: page.getByRole("article", { name: "You" }) });
  await expect(original).toBeVisible();
  const ring = original.locator('[data-attention="unread"]');
  const flash = original.locator('[data-attention="flash"]');

  // A focused completion is already seen and must produce neither indicator nor placeholder.
  await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
  await expect(original.locator(".agent-work-summary .agent-work-spinner")).toHaveCount(0);
  await expect(original.getByText("Completed", { exact: true })).toHaveCount(0);
  await expect(ring).toHaveCount(0);
  await expect(flash).toHaveCount(0);
  await daemon.emit({ type: "session.status", status: "running", turnId: "turn-2" });
  await expect(original.locator(".agent-work-summary .agent-work-spinner")).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await expect(page.locator(".agent-window[data-active=true]")).toHaveCount(1);
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "false");

  await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-2" });
  await expect(ring).toBeVisible();
  await expect(ring).toHaveCSS("border-top-width", "2px");
  await expect(ring).toHaveCSS("animation-name", "window-attention-arrival");
  await expect(ring).toHaveCSS("animation-duration", "0.6s");
  // The border touches the actual window content edge on all four sides.
  const paneBounds = await original.boundingBox();
  expect(await ring.boundingBox()).toEqual(paneBounds);
  const attentionColor = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--attention-ring)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(ring).toHaveCSS("border-top-color", attentionColor);
  await expect(ring).toHaveCSS("opacity", "1");
  await expect(ring).toHaveCSS("pointer-events", "none");
  await expect(page.locator('[data-attention="unread"]')).toHaveCount(1);
  await expect(flash).toHaveCount(0);
  // Clicking through the ring focuses the actual pane and dismisses unread state.
  await original.getByRole("textbox", { name: "Message" }).click();
  await expect(ring).toHaveCount(0);
  await expect(flash).toBeVisible();
  await expect(flash).toHaveCSS("animation-duration", "0.6s");
  await expect(flash).toHaveCount(0);
  await composer(page).last().click();
  await original.getByRole("textbox", { name: "Message" }).click();
  await expect(flash).toHaveCount(0);

  // A cancelled turn never looks like a successful completion.
  await daemon.emit({ type: "session.status", status: "running", turnId: "turn-3" });
  await composer(page).last().click();
  await daemon.emit({ type: "session.status", status: "idle", outcome: "interrupted", turnId: "turn-3", startedAt: startAt,
    error: "Interrupted by user." }, new Date(Date.parse(startAt) + 12000).toISOString());
  await expect(original.getByText("Stopped after 12s", { exact: true })).toBeVisible();
  await expect(original.getByText("Interrupted by user.", { exact: true })).toBeVisible();
  await expect(ring).toHaveCount(0);
});

test("inline approvals preserve native actions, structured details and request navigation", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("Review a change");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const choices = [
    { id: "accept", label: "Approve once", effect: "allow", scope: "once" },
    { id: "acceptForSession", label: "Approve for this session", effect: "allow", scope: "session" },
    { id: "decline", label: "Deny", effect: "deny" },
    { id: "cancel", label: "Stop working", effect: "stop" },
  ] satisfies import("@unimux/agent-protocol").ApprovalChoice[];
  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "command", turnId: "turn-1",
    title: "Run command", reason: "Requires approval to run outside the normal sandbox.",
    detail: { kind: "command", command: "npm test", cwd: directory, environment: "local", additionalPermissions: JSON.stringify({ fileSystem: { read: [directory] } }) }, choices } });
  const card = page.getByRole("region", { name: "Approval request" });
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("heading", { name: "Run command" })).toBeVisible();
  await expect(card.getByText("npm test", { exact: true })).toBeVisible();
  const commandContext = card.locator(".agent-approval-command-context");
  await expect(commandContext.getByText(directory, { exact: true })).toBeVisible();
  await expect(commandContext.getByText("local", { exact: true })).toHaveCSS("text-align", "end");
  await expect(card.getByText("Command", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Working directory", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Environment", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Additional permissions", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve once" })).toHaveClass(/button--primary.*button--pill/);
  await expect(card.getByRole("button", { name: "Deny" })).toHaveClass(/button--secondary.*button--pill/);
  await expect(card.getByRole("button", { name: "Stop working" })).toHaveClass(/button--secondary.*button--pill/);
  await expect(card.getByRole("button", { name: "Cancel request" })).toHaveCount(0);
  const blue = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--attention-ring)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(card).toHaveCSS("border-top-color", blue);
  await page.setViewportSize({ width: 490, height: 560 });
  await expect.poll(() => card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(card.getByRole("button", { name: "Approve once" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Deny" })).toBeVisible();
  await expect(card.getByRole("button", { name: "More approval options" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Approve for this session" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Stop working" })).toBeVisible();
  expect(daemon.calls.filter(call => call.method === "session.respond")).toHaveLength(0);

  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "patch", turnId: "turn-1",
    title: "Apply file changes", detail: { kind: "fileChange",
      changes: [{ path: "settings.json", operation: "update", movePath: "renamed.json", diff: "-before\n+after" }] },
    choices: choices.filter(choice => choice.id === "accept" || choice.id === "cancel") } });
  await expect(card).toHaveCount(2);
  const command = card.filter({has:page.getByRole("heading",{name:"Run command"})});
  const patch = card.filter({has:page.getByRole("heading",{name:"Apply file changes"})});
  await expect(patch.getByText("settings.json", { exact: true })).toBeVisible();
  await expect(patch.getByText("renamed.json", { exact: true })).toBeVisible();
  await expect(patch.getByText("-before +after")).toBeVisible();
  const review = page.getByRole("button",{name:"Review requests (2)"});
  await review.click();
  await expect(command).toBeFocused();
  await review.click();
  await expect(patch).toBeFocused();
  await command.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(card).toHaveCount(1);
  expect(daemon.calls.findLast(call => call.method === "session.respond")?.params).toMatchObject({ requestId: "command", response: { choice: "decline" } });
  expect(daemon.calls.filter(call => call.method === "session.interrupt")).toHaveLength(0);
  await expect(patch.getByRole("button", { name: "Approve for this session" })).toHaveCount(0);
  await expect(patch.getByRole("button", { name: "Deny" })).toHaveCount(0);
  await patch.getByRole("button", { name: "Stop working" }).click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.findLast(call => call.method === "session.respond")?.params).toMatchObject({ requestId: "patch", response: { choice: "cancel" } });
  expect(daemon.calls.filter(call => call.method === "session.interrupt")).toHaveLength(0);

  // Providers without a native stop approval choice can use the existing,
  // correlated foreground turn interrupt; no synthetic permission is offered.
  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "native-only", turnId: "turn-1",
    title: "Allow tool?", detail: { kind: "tool", tool: "Read", input: JSON.stringify({ file_path: "a.txt" }) },
    choices: [{ id: "allow", label: "Approve once", effect: "allow", scope: "once" }, { id: "deny", label: "Deny", effect: "deny" }] } });
  await card.getByRole("button", { name: "Stop working" }).click();
  await expect.poll(() => daemon.calls.filter(call => call.method === "session.interrupt").length).toBe(1);
  expect(daemon.calls.findLast(call => call.method === "session.interrupt")?.params.turnId).toBe("turn-1");
  expect(daemon.calls.filter(call => call.method === "session.respond")).toHaveLength(2);
  await expect(card).toHaveCount(0);
});

test("all live requests use window attention, and withdrawal cannot erase other notices", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("Work needing input");
  await sendButton(page).click();
  const original = page.locator(".window-host").filter({ has: page.getByRole("article", { name: "You" }) });
  await expect(original).toBeVisible();
  const ring = original.locator('[data-attention="unread"]');
  const flash = original.locator('[data-attention="flash"]');
  const approval = (id: string) => ({ type: "request.opened" as const, request: {
    kind: "approval" as const, id, turnId: "turn-1", title: "Approve change", choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }],
  } });

  // A request arriving in the active pane needs no visual notification.
  await daemon.emit(approval("focused"));
  await expect(original.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(ring).toHaveCount(0);
  await expect(flash).toHaveCount(0);
  await daemon.emit({ type: "request.closed", requestId: "focused" });

  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "false");

  // Each request kind is a live attention reason, even without a foreground turn.
  await daemon.emit(approval("approval"));
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "request.opened", request: { id: "question", turnId: null, kind: "question",
    questions: [{ id: "scope", prompt: "Which scope?" }] } });
  await daemon.emit({ type: "request.closed", requestId: "approval" });
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "request.opened", request: { id: "form", turnId: null, kind: "form",
    title: "Connector", description: "Choose a value", fields: [{ id: "enabled", type: "boolean", label: "Enabled", required: true }] } });
  await daemon.emit({ type: "request.closed", requestId: "question" });
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "request.opened", request: { id: "link", turnId: null, kind: "link",
    title: "Sign in", description: "Open the connector", url: "https://example.com/" } });
  await daemon.emit({ type: "request.closed", requestId: "form" });
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "request.closed", requestId: "link" });
  await expect(ring).toHaveCount(0);

  await daemon.emit(approval("acknowledged"));
  await expect(ring).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).first().click();
  await expect(ring).toHaveCount(0);
  await expect(flash).toBeVisible();
  await expect(original.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(flash).toHaveCount(0);
  expect(daemon.calls.filter(({ method }) => method === "session.respond")).toHaveLength(0);

  // Reconnection must not re-notify an acknowledged request; newly discovered
  // pending requests are still delivered from the authoritative snapshot.
  await page.getByRole("tab", { name: "Agent" }).last().click();
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "false");
  await daemon.disconnect();
  await expect.poll(() => daemon.calls.filter(({ method }) => method === "session.subscribe").length).toBe(2);
  await expect(original.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(ring).toHaveCount(0);
  await daemon.disconnect();
  await daemon.emit(approval("while-disconnected"));
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "request.closed", requestId: "acknowledged" });
  await expect(ring).toBeVisible();
  await daemon.emit({ type: "session.status", status: "idle", outcome: "failed", turnId: "turn-1", startedAt: startAt,
    errorCode: "rate_limit", error: "Try again later." }, new Date(Date.parse(startAt) + 5000).toISOString());
  await daemon.emit({ type: "request.closed", requestId: "while-disconnected" });
  await expect(original.getByRole("group", { name: "Response error" })).toBeVisible();
  await expect(original.getByText("Failed after 5s", { exact: true })).toBeVisible();
  await expect(ring).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).first().click();
  await expect(flash).toBeVisible();
  await expect(flash).toHaveCount(0);
  await expect(ring).toHaveCount(0);
});

test("pending requests in a fresh snapshot still request attention only for unfocused panes", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("Wait for input");
  await sendButton(page).click();
  const original = page.locator(".window-host").filter({ has: page.getByRole("article", { name: "You" }) });
  await expect(original).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "false");
  await daemon.emit({ type: "request.opened", request: { id: "restored", turnId: "turn-1", kind: "approval",
    title: "Pending approval", choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }] } });
  await expect(original.locator('[data-attention="unread"]')).toBeVisible();
  await page.reload();
  await expect(original.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "false");
  await expect(original.locator('[data-attention="unread"]')).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).first().click();
  await expect(original.locator('[data-attention="flash"]')).toBeVisible();
  await expect(original.locator('[data-attention="flash"]')).toHaveCount(0);
  await page.reload();
  await expect(original.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(original.locator(".agent-window")).toHaveAttribute("data-active", "true");
  await expect(original.locator(".window-attention-ring")).toHaveCount(0);
  expect(daemon.calls.filter(({ method }) => method === "session.respond")).toHaveLength(0);
});

for (const desktop of [false, true]) {
  test(`${desktop ? "desktop" : "preview"} completion attention survives switching workspaces and old history never replays it`, async ({ page }) => {
    const daemon = await agentDaemon(page, { desktop });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await composer(page).fill("Background work");
    await sendButton(page).click();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    const navigation = page.getByRole("navigation", { name: "Workspaces" });
    await navigation.getByRole("button", { name: "Experiments", exact: true }).click();
    await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
    await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
    await navigation.getByRole("button", { name: "unimux", exact: true }).click();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    await expect(page.locator('[data-attention="flash"]')).toBeVisible();
    await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
    expect(daemon.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(1);
    await page.reload();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    await expect(page.locator(".window-attention-ring")).toHaveCount(0);
  });
}

test("a hidden tab receives completion through reconnect and acknowledges it only on focus", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("Hidden work");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
  await daemon.disconnect();
  await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
  await expect.poll(() => daemon.calls.filter(({ method }) => method === "session.subscribe").length).toBe(2);
  await expect(page.locator(".window-attention-ring")).toHaveCount(0);
  await page.getByRole("tab", { name: "Agent" }).first().click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await expect(page.locator('[data-attention="flash"]')).toBeVisible();
  await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
});

test("completion in an inactive OS window stays unread until the window returns to focus", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("Work while away");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(page.locator(".agent-window")).toHaveAttribute("data-active", "false");
  await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
  await expect(page.locator('[data-attention="unread"]')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator('[data-attention="unread"]')).toHaveCount(0);
  await expect(page.locator('[data-attention="flash"]')).toBeVisible();
  await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
});

test("live activity shows deterministic summaries, reasoning, plans, waiting and completed timing", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("Inspect the project");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const startedAt = new Date(Date.now() - 2000).toISOString();
  await daemon.emit({ type: "turn.phase", turnId: "turn-1", phase: "running", startedAt });
  const status = page.locator("[data-chat-row=\"work:turn-1\"]");
  await expect(status.locator(".agent-work-summary-label")).toHaveText("Working");
  await expect(status.locator(".agent-work-time")).toBeVisible();
  const labelX = async () => (await status.locator(".agent-work-summary-label").boundingBox())?.x;
  const initialX = await labelX();
  const icon = status.locator(".agent-work-summary-icon");
  const statusIcon = icon.locator(".agent-work-summary-state");
  const arrow = icon.locator(".agent-work-chevron");
  await expect(statusIcon).toBeVisible();
  await expect(arrow).toHaveCount(0);
  await daemon.emit({ type: "activity.updated", category: "reasoning", itemId: "thought", name: "Reasoning", status: "running", turnId: "turn-1" });
  await daemon.emit({ type: "activity.delta", itemId: "thought", channel: "detail", delta: "Inspecting the layout.", turnId: "turn-1" });
  await expect(status).toContainText("Thinking");
  const thinking = page.getByRole("button", { name: "Thinking", exact: true });
  await page.mouse.move(0, 0);
  await expect(statusIcon).toBeVisible();
  await expect(arrow).toBeHidden();
  expect(await labelX()).toBe(initialX);
  await thinking.hover();
  await expect(statusIcon).toBeHidden();
  await expect(arrow).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await thinking.click();
  await page.mouse.move(0, 0);
  await expect(arrow).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
  await daemon.emit({ type: "activity.updated", category: "reasoning", itemId: "thought", name: "Reasoning", status: "completed", turnId: "turn-1", detail: "Inspecting the layout." });
  await daemon.emit({ type: "tool.updated", category: "read", itemId: "read", name: "Read", status: "completed", turnId: "turn-1", paths: ["app.ts"] });
  await daemon.emit({ type: "tool.updated", category: "command", itemId: "test", name: "Command", status: "running", turnId: "turn-1", target: "npm test", detail: "npm test" });
  await daemon.emit({ type: "activity.delta", itemId: "test", channel: "output", delta: "Test started", turnId: "turn-1" });
  await expect(status).toContainText("Running command");
  await expect(status.locator(".agent-work-spinner")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Running command" })).toBeVisible();
  const commandRow = page.locator(".agent-work-row").filter({ has: page.locator("pre").getByText("npm test", { exact: true }) });
  await expect(commandRow.locator(".agent-work-title")).toHaveText("Running command");
  await expect(commandRow.locator("pre").getByText("npm test", { exact: true })).toHaveCount(1);
  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "background", turnId: null,
    title: "Background approval", choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }] } });
  await expect(status).toContainText("Running command");
  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "foreground", turnId: "turn-1", itemId: "test",
    title: "Foreground approval", choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }] } });
  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await expect(status).toContainText("Awaiting approval");
  await expect(status.locator(".agent-work-spinner")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Awaiting approval" })).toBeVisible();
  await expect(page.locator(".agent-work-summary > button .agent-work-spinner")).toHaveCount(0);
  await daemon.emit({ type: "request.closed", requestId: "foreground" });
  await daemon.emit({ type: "request.closed", requestId: "background" });
  await daemon.emit({ type: "session.status", status: "running", turnId: "turn-1" });
  await daemon.emit({ type: "tool.updated", category: "command", itemId: "test", name: "Command", target: "npm test",
    status: "completed", turnId: "turn-1", output: "Test passed" });
  await expect(commandRow.locator(".agent-work-title")).toHaveText("Ran command");
  await daemon.emit({ type: "activity.updated", category: "plan", itemId: "plan", name: "Plan", status: "running", turnId: "turn-1",
    steps: [{ text: "Inspect", status: "completed" }, { text: "Verify", status: "running" }] });
  await expect(page.getByRole("heading", { name: "Task plan" })).toBeVisible();
  await expect(page.getByText("Verify", { exact: true })).toBeVisible();
  await daemon.emit({ type: "activity.updated", category: "plan", itemId: "plan", name: "Plan", status: "completed", turnId: "turn-1",
    steps: [{ text: "Inspect", status: "completed" }, { text: "Verify", status: "completed" }] });
  const responseStart = new Date(Date.parse(startedAt) + 24000).toISOString();
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "answer", phase: "final", delta: "Verified." }, responseStart);
  const work = page.getByRole("button", { name: "Worked for 24s", exact: true });
  await expect(work).toBeVisible();
  await expect(status.locator(".agent-work-time")).toHaveCount(0);
  expect(await labelX()).toBe(initialX);
  await expect(arrow).toBeVisible();
  // One disclosure contains every work item, including the plan and reasoning.
  await expect(page.locator(".agent-work-summary > button")).toHaveCount(1);
  if (await work.getAttribute("aria-expanded") === "false") await work.click();
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
  await expect(page.getByText("Verify", { exact: true })).toBeVisible();
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "answer", phase: "final", startSequence: 18, startedAt: responseStart, text: "Verified." });
  await daemon.emit({ type: "session.status", status: "idle", turnId: "turn-1", outcome: "completed", startedAt },
    new Date(Date.parse(startedAt) + 65000).toISOString());
  await expect(status.locator(".agent-work-time")).toHaveCount(0);
  await expect(work).toBeVisible();
  await expect(page.getByText("1m 5s", { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(work).toBeVisible();
  await expect(work).toHaveAttribute("aria-expanded", "false");
  await page.mouse.move(0, 0);
  await expect(icon.locator(".lucide-clock")).toBeVisible();
  await expect(arrow).toBeHidden();
  expect(await labelX()).toBe(initialX);
  await work.focus();
  await expect(arrow).toBeVisible();
  await expect(statusIcon).toBeHidden();
  expect(await labelX()).toBe(initialX);
  await work.click();
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
});

test("scrolling stays inside explicit regions and nested code scrolls only horizontally", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({ width: 650, height: 440 });
  await page.goto("/");
  await composer(page).fill("Show a long result");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const transcript = page.getByRole("region", { name: "Conversation" });
  const markdown = ["```txt", "long".repeat(250), "```", "",
    ...Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1}.`)].join("\n\n");
  await daemon.emit({ type: "message.assistant", itemId: "long-result", turnId: "turn-1",
    startSequence: 3, startedAt: startAt, text: markdown });
  const code = transcript.locator(".agent-code pre");
  await expect(code).toBeAttached();
  await expect(transcript).toHaveCSS("overflow-y", "auto");
  await expect(transcript).toHaveCSS("overflow-x", "hidden");
  await expect(transcript).toHaveCSS("overscroll-behavior", "none");
  await expect(code).toHaveCSS("overflow-x", "auto");
  await expect(code).toHaveCSS("overflow-y", "hidden");
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCSS("overflow-y", "auto");
  await expect(page.getByRole("navigation", { name: "Workspaces" })).toHaveCSS("overflow-y", "auto");
  if (await page.evaluate(() => CSS.supports("scrollbar-width: thin"))) {
    for (const region of [transcript, code, page.getByRole("textbox", { name: "Message" }),
      page.getByRole("navigation", { name: "Workspaces" })]) {
      await expect(region).toHaveCSS("scrollbar-width", "thin");
    }
  }
  if (await page.evaluate(() => CSS.supports("scrollbar-color", "currentColor currentColor"))) {
    const color = await page.locator("html").evaluate(element => getComputedStyle(element).scrollbarColor);
    await expect(code).toHaveCSS("scrollbar-color", color);
    await expect(transcript).toHaveCSS("scrollbar-color", color);
  }
  await transcript.evaluate(element => { element.scrollTop = 0; });
  await expect(code).toBeInViewport();
  await expect.poll(() => code.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
  await code.hover();
  await page.mouse.wheel(400, 0);
  await expect.poll(() => code.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBe(0);
  // Vertical scrolling over a horizontal-only code block still moves the transcript.
  await page.mouse.wheel(0, 250);
  await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await transcript.evaluate(element => { element.scrollTop = element.scrollHeight; });
  const bottom = await transcript.evaluate(element => element.scrollTop);
  await transcript.hover({ position: { x: 8, y: 30 } });
  await page.mouse.wheel(700, 900);
  await page.locator(".app-chrome").hover();
  await page.mouse.wheel(700, 900);
  await expect(page.locator("html")).toHaveCSS("overflow", "hidden");
  await expect(page.locator("html")).toHaveCSS("overscroll-behavior", "none");
  await expect.poll(() => page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0, 0]);
  expect(await page.evaluate(() => {
    const root = document.documentElement;
    return [root.scrollWidth - root.clientWidth, root.scrollHeight - root.clientHeight];
  })).toEqual([0, 0]);
  expect(await transcript.evaluate(element => element.scrollTop)).toBe(bottom);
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
  const tools = original.getByRole("button", { name: "Working", exact: true });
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

test("Markdown links open and copy independently of provider-confirmed citation groups", async ({ page }) => {
  const daemon = await agentDaemon(page);
  const faviconRequests: string[] = [];
  await page.route("https://www.google.com/s2/favicons?**", async route => {
    faviconRequests.push(route.request().url());
    await route.fulfill({ status: 404 });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { (window as Window & { copiedLink?: string }).copiedLink = text; },
    } });
  });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("Show links");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const url = "https://example.com/docs?q=private#anchor";
  const text = `[Read documentation](${url}) and [Local web app](http://localhost:1420) and [Unsafe](javascript:alert%281%29) and [Credentials](https://user:pass@example.com)

A footnote.[^1]

[^1]: Footnote content.`;
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "response", delta: text });
  const article = page.getByRole("article", { name: "Assistant" });
  const ordinary = article.getByRole("link", { name: "Read documentation" });
  await expect(ordinary).toHaveAttribute("href", url);
  await expect(ordinary).toHaveAttribute("title", url);
  await expect(article.getByRole("group", { name: "Citations" })).toHaveCount(0);
  await expect(article.getByRole("link", { name: "Unsafe" })).toHaveCount(0);
  await expect(article.getByRole("link", { name: "Credentials" })).toHaveCount(0);
  expect(faviconRequests).toEqual([]);
  await ordinary.click();
  await expect.poll(() => daemon.openedLinks).toEqual([url]);
  await expect.poll(() => faviconRequests.some(url => url.includes("domain=example.com") && !url.includes("private"))).toBe(true);
  await article.getByRole("link", { name: "Local web app" }).click();
  await expect.poll(() => daemon.openedLinks).toEqual([url, "http://localhost:1420/"]);
  await ordinary.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy link" }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { copiedLink?: string }).copiedLink)).toBe(url);
  const citations = [
    { url: "https://source-one.example.org/", title: "Source one" },
    { url: "https://source-two.example.org/", title: "Source two" },
    { url: "https://source-three.example.org/", title: "Source three" },
  ];
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "response", text,
    startSequence: 3, startedAt: startAt, citations });
  const group = article.getByRole("group", { name: "Citations" });
  await expect(group.getByRole("link")).toHaveCount(2);
  await expect(ordinary).not.toHaveClass(/agent-citation/);
  await expect(group.getByRole("link", { name: "Source one" })).toHaveClass(/agent-citation/);
  await group.getByRole("button", { name: "Show 1 more citations" }).click();
  await expect(group.getByRole("link")).toHaveCount(3);
  await group.getByRole("link", { name: "Source three" }).click();
  await expect.poll(() => daemon.openedLinks.at(-1)).toBe(citations[2]!.url);
  await group.getByRole("button", { name: "Show fewer citations" }).click();
  await expect(group.getByRole("link")).toHaveCount(2);
  await page.reload();
  await expect(page.getByRole("group", { name: "Citations" }).getByRole("link")).toHaveCount(2);
  await expect(page.getByRole("link", { name: "Read documentation" })).toBeVisible();
});

test("attach, steer, queue and remove follow-ups through capability-driven composer", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.getByRole("button", { name: "Attach files" }).click();
  await expect(page.getByRole("button", { name: "Remove diagram.png" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Remove diagram.png" })).toBeVisible();
  await composer(page).fill("Review this");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toContainText("diagram.png");
  expect(daemon.calls.find(c => c.method === "session.send")?.params.attachments).toEqual([{ id: "a".repeat(64), name: "diagram.png", mimeType: "image/png", size: 80 }]);
  await composer(page).fill("After that, summarize");
  await page.getByRole("button", { name: "Queue follow-up" }).click();
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toContainText("After that, summarize");
  await composer(page).fill("Focus on the diagram");
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(2);
  await expect(page.getByText("Guidance queued by provider")).toBeVisible();
  const sent = daemon.calls.filter(c => c.method === "session.send");
  expect(sent.map(c => c.params.delivery)).toEqual([undefined, "queue", "steer"]);
  expect(sent[2]?.params.expectedTurnId).toBe("turn-1");
  await daemon.emit({ type: "message.delivery", turnId: "turn-1", clientMessageId: String(sent[2]?.params.clientMessageId), steering: { status: "applied" } });
  await expect(page.getByText("Guidance accepted into context")).toBeVisible();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toHaveCount(0);
  await daemon.emit({ type: "request.opened", request: { id: "mcp", turnId: null, kind: "form", title: "Connector", description: "Choose a value", approvalScopes: ["session"], fields: [{ id: "enabled", type: "boolean", label: "Enabled", required: true }, { id: "tags", type: "strings", label: "Tags", required: true }] } });
  await page.getByRole("combobox", { name: "Enabled" }).selectOption("false");
  await page.getByRole("button", { name: "Add Tags" }).click();
  await page.getByRole("textbox", { name: "Tags 1" }).fill("one, including a comma");
  await page.getByRole("button", { name: "Add Tags" }).click();
  await page.getByRole("textbox", { name: "Tags 2" }).fill("two");
  await page.getByRole("combobox", { name: "Authorization scope" }).selectOption("session");
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  expect(daemon.calls.find(c => c.method === "session.respond")?.params.response).toEqual({ form: { enabled: false, tags: ["one, including a comma", "two"] }, scope: "session" });
});


test("async question cards survive reload, commentary is muted live, and final answer folds work", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Inspect");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"message.delta",turnId:"turn-1",itemId:"comment",phase:"commentary",delta:"Checking options."});
  const commentary=page.locator(".agent-message--commentary");
  await expect(commentary).toContainText("Checking options.");
  await expect(commentary).not.toHaveAttribute("data-nested");
  await expect(commentary.locator(".agent-work-icon")).toHaveCount(0);
  await expect(commentary.getByText("Commentary",{exact:true})).toHaveCount(0);
  const muted = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--text-muted)";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(commentary).toHaveCSS("color",muted);
  await expect(commentary.locator(".agent-markdown")).toHaveCSS("color",muted);
  const liveFold=page.locator('[data-chat-row="work:turn-1"] button');
  const liveMessage=await commentary.elementHandle();
  await liveFold.click();
  await expect(commentary).toHaveAttribute("data-nested","true");
  await expect(commentary.locator(".agent-work-icon")).toBeVisible();
  await expect(commentary.getByText("Commentary",{exact:true})).toHaveCount(0);
  await liveFold.click();
  await expect(commentary).not.toHaveAttribute("data-nested");
  await expect(commentary.locator(".agent-work-icon")).toHaveCount(0);
  expect(await liveMessage?.evaluate(element=>element.isConnected)).toBe(true);
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"comment",phase:"commentary",startSequence:3,startedAt:startAt,text:"Checking options."});
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"read",category:"read",name:"Read",status:"completed",paths:["app.ts"]});
  await daemon.emit({type:"message.delta",turnId:"turn-1",itemId:"question",delta:"Pick a color"});
  await daemon.emit({type:"request.opened",request:{id:"async:turn-1:question",kind:"question",turnId:"turn-1",responseMode:"message",questions:[{id:"0",prompt:"Pick a color",options:[{id:"0",label:"Blue"}]}]}});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"final",phase:"final",startSequence:7,startedAt:startAt,text:"Ready when you are."});
  await daemon.emit({type:"session.status",status:"idle",turnId:"turn-1",outcome:"completed",startedAt:startAt});
  const card=page.getByRole("region",{name:"Agent questions"});
  await expect(card).toBeVisible();
  await expect(page.getByRole("article",{name:"Assistant"})).toHaveCount(1);
  await expect(commentary).toHaveCount(0);
  const finalAnswer=page.getByRole("article",{name:"Assistant"});
  await expect(finalAnswer).not.toHaveCSS("color",muted);
  await expect(finalAnswer.locator(".agent-work-icon")).toHaveCount(0);
  await expect(page.getByRole("button",{name:/^Worked for /})).toBeVisible();
  await page.reload();
  await expect(card).toBeVisible();
  await card.getByText("Blue",{exact:true}).click();
  await card.getByRole("button",{name:"Submit answers"}).click();
  await expect(card).toHaveCount(0);
  const work=page.getByRole("button",{name:/^Worked for /});
  await work.click();
  await expect(commentary).toHaveAttribute("data-nested","true");
  await expect(commentary.locator(".agent-work-icon")).toBeVisible();
  await expect(commentary).toHaveCSS("color",muted);
  await expect(commentary.getByText("Commentary",{exact:true})).toHaveCount(0);
  const history=page.locator('[data-chat-row="assistant:turn-1:question"]');
  await expect(history).toContainText("Blue");
  await expect(history).toContainText("Answered");
  await page.reload();
  await work.click();
  await expect(history).toContainText("Answered");
});

test("generated image, native diff and highlighted fenced code render from durable items",async({page})=>{
  const daemon=await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Show output");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"image",category:"image",name:"Image",status:"completed",attachments:[{id:"b".repeat(64),name:"Generated image",mimeType:"image/png",size:68}]});
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"edit",category:"edit",name:"Edit",status:"completed",paths:["app.ts"],fileChanges:[{path:"app.ts",operation:"update",diff:"-old\n+new"}]});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"code",startSequence:5,startedAt:startAt,text:"```js\nconst value = 42;\n```"});
  const image=page.getByRole("img",{name:"Generated image"});
  await expect(image).toBeVisible();
  await expect.poll(()=>image.evaluate((element:HTMLImageElement)=>element.naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator(".agent-code .hljs-keyword")).toHaveText("const");
  await expect(page.locator(".agent-code")).toHaveCSS("border-radius","8px");
  await page.getByRole("button",{name:/^Worked for /}).click();
  await page.getByText("Changed app.ts",{exact:true}).click();
  await expect(page.locator(".agent-diff [data-diff=add]")).toContainText("+new");
  await page.reload();
  await expect(image).toBeVisible();
  await expect(page.locator(".agent-code .hljs-keyword")).toHaveText("const");
});


test("expanded work preserves canonical chronology and pending input survives folding", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Review the project");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"read",name:"Read",category:"read",status:"completed",paths:["app.ts"],detail:"Read app.ts"});
  await daemon.emit({type:"message.user",turnId:"turn-1",clientMessageId:"steer",text:"Check the tests too"});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"partial",phase:"partial",startSequence:5,startedAt:startAt,text:"The layout looks good."});
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"command",name:"Command",category:"command",status:"running",detail:"npm test"});
  await daemon.emit({type:"request.opened",request:{id:"approve-test",turnId:"turn-1",itemId:"command",kind:"approval",title:"Run tests",detail:{kind:"command",command:"npm test",cwd:directory,environment:"local"},choices:[{id:"allow",label:"Approve once",effect:"allow",scope:"once"}]}});
  const approval=page.getByRole("region",{name:"Approval request"});
  await expect(approval).toBeVisible();
  await expect(page.getByRole("button",{name:"Review request"})).toBeVisible();
  const transcript=page.getByRole("region",{name:"Conversation"});
  const fold=transcript.locator('[data-chat-row="work:turn-1"] button');
  await fold.click();
  await expect(transcript.locator('[data-chat-row="activity:turn-1:read"]')).toBeVisible();
  await approval.getByRole("button",{name:"Approve once"}).click();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"command",name:"Command",category:"command",status:"completed",output:"Tests passed"});
  await daemon.emit({type:"request.opened",request:{id:"async:turn-1:next",turnId:"turn-1",responseMode:"message",kind:"question",questions:[{id:"answer",prompt:"Anything else?",allowOther:true}]}});
  const question=page.getByRole("region",{name:"Agent questions"});
  const field=question.getByRole("textbox",{name:"Anything else?"});
  await field.fill("Check the README");
  await fold.click();
  await expect(field).toHaveValue("Check the README");
  await expect(transcript.locator('[data-chat-row="activity:turn-1:read"]')).toHaveCount(0);
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"final",phase:"final",startSequence:12,startedAt:startAt,text:"The tests passed."});
  await daemon.emit({type:"session.status",turnId:"turn-1",status:"idle",outcome:"completed",startedAt:startAt});
  await expect(field).toHaveValue("Check the README");
  await fold.click();
  const order=()=>transcript.locator("[data-chat-row]").evaluateAll(rows=>rows.map(row=>(row as HTMLElement).dataset.chatRow));
  const expected=["work:turn-1","activity:turn-1:read","user:steer","assistant:turn-1:partial","activity:turn-1:command","request:approve-test","assistant:turn-1:next","assistant:turn-1:final"];
  expect((await order()).slice(-expected.length)).toEqual(expected);
  await expect(transcript.locator('[data-chat-row="request:approve-test"]')).toContainText("Approved once");
  await question.getByRole("button",{name:"Submit answers"}).click();
  await expect(question).toHaveCount(0);
  expect((await order()).slice(-expected.length)).toEqual(expected);
  await page.reload();
  await fold.click();
  expect((await order()).slice(-expected.length)).toEqual(expected);
  await expect(transcript.locator('[data-chat-row="assistant:turn-1:next"]')).toContainText("Check the README");
});
