import { splitItem } from "../../daemon/src/services/agent/sessions/content";
import { htmlPreviewPage, htmlPreviewPolicy } from "../../daemon/src/services/agent/media/html-preview";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { LoginStatus, AppCommand, PeerHost, ProviderCommand, SessionTelemetry } from "@unimux/daemon-protocol";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { parseSlash, projectConversation, PROTOCOL_VERSION } from "@unimux/daemon-protocol";
import type { Attachment, InteractionResponse, QueuedMessage, PendingRequest, UsageReport, QuotaWindow, ProviderAuthState, SessionEvent, SessionEventBody, SessionSummary } from "@unimux/daemon-protocol";

import type { WorkspaceBoardState } from "../src/workspaces";
import { fromSnapshot, withEvent } from "../src/agentClient/session";
import { historySnapshot } from "../src/windows/agent/transcriptHistory";
import { projectTranscriptWindow } from "../src/windows/agent/transcriptWindow";
import { projectTimeline, isActivity } from "../src/windows/agent/timelineModel";
import { lookupCommand, resolveCommands, searchCommands } from "../src/windows/agent/commandCatalog";
import { expectThemeRepaint } from "./theme";
import { conversation, histories, longTurn, wideTable, type SeedEvent } from "./fixtures/transcript";
import { workspaceStorage } from "./fixtures/workspaceStorage";

test.use({ storageState: workspaceStorage });

const sessionQuota = { id: "primary", label: "Session", shortLabel: "sess", order: 0 };
const weeklyQuota = { id: "secondary", label: "Weekly", shortLabel: "wk", order: 1 };

const previewImage = readFileSync(new URL("./fixtures/preview.png",import.meta.url));
const previewVideo = readFileSync(new URL("./fixtures/preview.webm",import.meta.url));
const deferredOutput = "full command output ".repeat(15000);
const startAt = "2026-01-01T00:00:00.000Z";
const directory = "C:/checkout";
const homeDirectory = "C:/Users/unimux";
const fixtureActions: AppCommand[] = [
  { kind: "action", id: "app:model", name: "model", action: "model", description: "Choose a model." },
  { kind: "action", id: "app:connections", name: "connections", action: "connections", description: "Inspect connections." },
  { kind: "action", id: "app:freshChat", name: "clear", action: "freshChat", description: "Start a fresh conversation in this tab." },
  { kind: "action", id: "app:login", name: "login", action: "login", description: "Sign in to the selected provider." },
];

test("releasing a deferred result uses its new notice sequence and keeps its timeline position", () => {
  const base = {sessionId:"session", turnId:"turn", at:startAt};
  const [outcome] = projectConversation([{...base, type:"session.status", status:"idle", outcome:"completed", sequence:3, completionDeferred:true}]);
  if (outcome?.type !== "session.status") throw new Error("Missing outcome");
  const state = fromSnapshot({
    session:{id:"session", loginId:"claude", cwd:directory, status:"idle", turnId:null, createdAt:startAt, updatedAt:startAt},
    workState:"working", timeline:[outcome], sequence:6, pendingRequests:[], historyBefore:null,
  });
  const {completionDeferred, ...released} = outcome;
  const next = withEvent(state, {sessionId:"session", at:startAt, type:"conversation.item", sequence:7,
    workState:"idle", item:{...released,revision:7}});
  expect(next.latestFinishedTurn).toEqual({turnId:"turn",sequence:7,outcome:"completed"});
  expect(next.items).toMatchObject([{sequence:3,revision:7}]);
  expect(next.workState).toBe("idle");
});

test("streaming deltas preserve history until the assistant message settles", () => {
  const base = { at: startAt, sessionId: "session", turnId: "turn" };
  let state = fromSnapshot({
    workState: "working",
    session: { id: "session", loginId: "codex", cwd: directory, status: "running", turnId: "turn", createdAt: startAt, updatedAt: startAt },
    timeline: [], sequence: 0, pendingRequests: [], historyBefore: null,
  });
  const delta = { ...base, type: "message.delta" as const, itemId: "reply", delta: "x" };
  state = withEvent(state, { ...base, type: "message.user", text:"hello", sequence:1 });
  state = withEvent(state, { ...delta, sequence:2 });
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
  const session: SessionSummary = { id: "session", loginId: "codex", cwd: directory, status: "running", turnId: "turn",
    createdAt: startAt, updatedAt: startAt };
  const base = { sessionId: "session", turnId: "turn", at: startAt };
  const activity = { ...base, type: "tool.updated" as const, itemId: "read", name: "Read", category: "read" as const,
    paths: ["app.ts"], status: "running" as const, startSequence: 2, sequence: 2 };
  let state = fromSnapshot({ session, workState: "working", sequence: 5, timeline: projectConversation([{ ...activity, sequence: 5, output: "latest output" }]), historyBefore: 2, pendingRequests: [],
    activeTurn: { id: "turn", startedAt: startAt, phase: "running" } });
  const history = [{first:2,before:3,height:60,items:projectConversation([activity])}];
  const projected = projectTranscriptWindow(state, historySnapshot(history), new Set(["work:turn"]),{live:true,stopping:false,sending:false});
  expect(projected.retainedItems).toBe(1);
  expect(projected.rows.find(row=>row.entry?.kind==="item")?.entry).toMatchObject({item:{output:"latest output"}});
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

test("media progress shares turn disclosure while media results remain inline", () => {
  const session: SessionSummary = { id: "session", loginId: "codex", cwd: directory, status: "running", turnId: "turn",
    createdAt: startAt, updatedAt: startAt };
  let state = fromSnapshot({session, workState: "working", timeline: [], sequence: 0, pendingRequests: [], historyBefore: null});
  const base = {sessionId: session.id, turnId: "turn", at: startAt};
  const flags = {live:true, stopping:false, sending:false};
  const fold = new Set(["work:turn"]);
  const image = {...base, type:"tool.updated" as const, itemId:"image", category:"image" as const, name:"Image"};
  const output = {...base, type:"tool.updated" as const, itemId:"output", category:"media" as const, name:"Media"};
  state = withEvent(state, {...base, type:"message.user", text:"Generate an image", sequence:1});
  state = withEvent(state, {...image, status:"running", sequence:2});
  const collapsed = () => projectTimeline(state,new Set(),flags);
  const expanded = () => projectTimeline(state,fold,flags);
  expect(collapsed().entries.find(entry=>entry.kind==="work")).toMatchObject({label:"Generating image",expandable:true,sequence:2});
  expect(collapsed().hiddenHosts.get("activity:turn:image")).toBe("work:turn");
  expect(expanded().entries.find(entry=>entry.id==="activity:turn:image")).toMatchObject({nested:true,item:{status:"running"}});
  state = withEvent(state, {...image,status:"completed",sequence:3,attachments:[{id:"b".repeat(64),name:"Image.png",mimeType:"image/png",size:68}]});
  expect(collapsed().entries.find(entry=>entry.id==="activity:turn:image")).toMatchObject({nested:false,item:{status:"completed"}});
  expect(expanded().entries.find(entry=>entry.id==="activity:turn:image")).toMatchObject({nested:true,item:{status:"completed"}});
  expect(collapsed().entries.find(entry=>entry.kind==="work")).toMatchObject({expandable:true,sequence:2});
  state = withEvent(state, {...output,status:"failed",sequence:4,detail:"Media could not be saved"});
  expect(collapsed().hiddenHosts.get("activity:turn:output")).toBe("work:turn");
  expect(expanded().entries.find(entry=>entry.id==="activity:turn:output")).toMatchObject({nested:true,item:{status:"failed",detail:"Media could not be saved"}});
});

async function agentDaemon(page: Page, options: { failDetails?: string; unavailableLogin?: string; rejectDismiss?: boolean; rejectTitleModel?: (loginId: string, model?: string) => boolean; directoryReady?: Promise<void>; homeFolders?: string[]; sourceFileReady?: Promise<void>; sourceImage?: Buffer; sessionSnapshotReady?: Promise<void>; desktop?: boolean; windowWorkspace?: string; streamingPage?: (offset: number) => Promise<{ text: string; length: number } | undefined>; itemFields?: Record<string, unknown>; itemReadReady?: Promise<void>; failItemRead?: boolean; fileReady?: Promise<void>; fileBase?: string; providerListReady?: Promise<void>; detailsReady?: Promise<void>; claudeDetailsReady?: Promise<void>; usageReady?: Promise<void>; singleQuota?: boolean; customProvider?: boolean; sendReceipt?: Promise<void>; responseReady?: Promise<void>; history?: {pageSize:number; ready?:Promise<void>; delayMs?:number; fail?:boolean}; parity?: boolean; telemetry?: SessionTelemetry; advanced?: boolean; sessionSpeed?: boolean } = {}) {
  const fixtureAt = process.env.UNIMUX_VISUAL_AUDIT_DIR && options.parity ? new Date(Date.now() - 12000).toISOString() : startAt;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const openedSignInPages: string[] = [];
  const openedLinks: string[] = [];
  const peers: PeerHost[] = [];
  let connections = 0;
  const clients = new Map<Page, string>();
  const logins: LoginStatus[] = [
    { id: "claude", name: "Claude Code", available: true, canSignIn: true, commandActions: fixtureActions },
    { id: "codex", name: "Codex", available: true, commandActions: fixtureActions },
    ...(options.customProvider ? [{ id: "studio", name: "Studio", available: true, account: "studio@example.test" }] : []),
  ].map(p => ({ ...p, available:p.id !== options.unavailableLogin, providerId:p.id, providerName:p.name, kind:"default", enabled:true, providerEnabled:true }));
  let telemetryWatched = false;
  let telemetry: SessionTelemetry = options.telemetry ?? { revision: 0, context: { status: "unknown" } };
  type FixtureSession = { summary: SessionSummary; sequence: number; timeline: SessionEvent[]; pendingRequests: PendingRequest[]; queued: QueuedMessage[] };
  const sessions = new Map<string, FixtureSession>();
  const projected = new WeakMap<SessionEvent[], ReturnType<typeof projectConversation>>();
  let latest: FixtureSession | undefined;
  const attachment: Attachment = { id: "a".repeat(64), name: "diagram.png", mimeType: "image/png", size: 80 };
  let loseNextReceipt = false;
  let loseCreateReceipt = false;
  let folderPicks = 0;
  let auth: ProviderAuthState = { status: "signed_in" };
  const receipts = new Map<string, string>();
  const commandOverrides = new Map<string, ProviderCommand[]>();

  function send(packet: unknown, destination = page) {
    return destination.evaluate(({ id, packet }) => {
      const dispatch = (window as Window & { deliverAgentPacket?: (id: string, packet: unknown) => void }).deliverAgentPacket;
      dispatch?.(id, packet);
    }, { id: clients.get(destination)!, packet });
  }

  function usage(loginId: string, windows: QuotaWindow[], details: Partial<UsageReport> = {}) {
    return send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "login.usage.changed",
      params: { loginId, windows, resets: [], ...details } }) });
  }

  async function emit(body: SessionEventBody & Pick<SessionEvent, "workState">, at = fixtureAt, target = latest) {
    if (!target) throw new Error("Missing fixture session");
    const event: SessionEvent = { ...body, sessionId: target.summary.id, sequence: ++target.sequence, at };
    if (body.type === "session.status" && !body.overlapping) {
      target.summary = { ...target.summary, status: body.status, turnId: body.status === "idle" || body.status === "closed" ? null : body.turnId };
      event.workState ??= body.status === "running" ? "working" : body.status === "waiting" ? "waiting" : "idle";
    }
    if (body.type === "queue.changed") target.queued = body.queued;
    if (body.type === "request.opened") target.pendingRequests = [...target.pendingRequests, body.request];
    if (body.type === "request.closed") target.pendingRequests = target.pendingRequests.filter((item) => item.id !== body.requestId);
    target.timeline = [...target.timeline, event];
    await send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: event }) });
  }

  const workspaces = ["unimux", "Experiments"].map(name => ({ id: name.toLowerCase(), name }));
  const boards = new Map<string, WorkspaceBoardState>();
  let activeId = options.windowWorkspace ?? "unimux";
  let revision = 0;
  const notices = new Map<string, import("../src/windows/attentionLedger").NoticeRecord>();
  const workspaceList = () => workspaces.map(workspace => ({
    ...workspace, tabIds: Object.keys(boards.get(workspace.id)?.windows ?? {}),
    observer: options.windowWorkspace ? workspace.id : "test-window",
    observedWindows: workspace.id === activeId || options.windowWorkspace ? undefined : boards.get(workspace.id)?.windows ?? {},
  }));
  const host = options.desktop ? page : page.context();
  await host.exposeBinding("agentFixtureInvoke", async ({page: sender}, command: string, args?: {
    frame?: string; url?: string; id?: string; revision?: number; value?: import("../src/windows/attentionLedger").NoticeState | null; patch?: { workspace?: { id: string; board: WorkspaceBoardState } };
  }) => {
    if (options.desktop && command.startsWith("desktop_")) {
      if (command === "desktop_workspaces") return workspaceList();
      if (command === "desktop_attention_snapshot") return [...notices.values()];
      if (command === "desktop_attention_write") {
        const id = args!.id!;
        const before = notices.get(id) ?? { id, revision: 0, state: null };
        if (before.revision !== args!.revision) return { ...before, outcome: "conflict" };
        const next = { id, revision: before.revision + 1, state: args!.value ?? null };
        notices.set(id, next);
        return { ...next, outcome: "saved" };
      }
      if (command === "desktop_save") {
        const board = args?.patch?.workspace;
        if (board) boards.set(board.id, board.board);
        return ++revision;
      }
      if (command === "desktop_open_workspace") activeId = args!.id!;
      if (command === "desktop_bootstrap" || command === "desktop_open_workspace") return {
        shell: { activeId, workspaces: workspaceList(), sidebarVisible: true }, board: boards.get(activeId) ?? { windows: {} },
        revision,
      };
      return;
    }
    if (command === "agent_home_directory") return homeDirectory;
    if (command === "agent_connect") {
      clients.set(sender, String(++connections));
      return {connectionId:clients.get(sender)};
    }
    if (command === "agent_choose_attachments" && options.parity) return ["C:/diagram.png"];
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
    const respond = (result: unknown) => send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, result }) }, sender);
    const reject = (message: string) => send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32009, message } }) }, sender);
    const target = params.sessionId ? sessions.get(String(params.sessionId)) : latest;
    const session = target?.summary;
    const queued = target?.queued ?? [];
    const pendingRequests = target?.pendingRequests ?? [];
    const publish = (body: SessionEventBody) => emit(body, fixtureAt, target);
    switch (method) {
      case "hosts.list": return respond({
        local: { id: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", name: "Desktop", version: PROTOCOL_VERSION, homeDirectory },
        available: true, enabled: true, sharing: true, listening: false, peers,
      });
      case "directory.list": {
        folderPicks++;
        await options.directoryReady;
        if (params.path === null) return respond({ path: null, directories: [{ name: "C:/", path: "C:/" }] });
        const path = params.path ?? homeDirectory;
        if (path === "C:/Users/denied") {
          return send({ type:"frame", frame:JSON.stringify({jsonrpc:"2.0", id, error:{code:-32603, message:"Access denied"}}) }, sender);
        }
        return respond(path === homeDirectory ? { path, parent: "C:/Users",
          directories: (options.homeFolders ?? []).map(name => ({ name, path: path + "/" + name })) } :
          path === "C:/Users" ? { path, parent: "C:/", directories: [{name:"denied",path:"C:/Users/denied"}] } :
          path === "C:/" ? { path, parent: null, directories: [{ name: "checkout", path: directory }, { name: "Users", path: "C:/Users" }] } :
          { path, parent: "C:/", directories: [] });
      }
      case "git.open": return respond({handle:"fixture-source"});
      case "git.external":
      case "git.close": return respond(null);
      case "git.changes": return respond([{path:"file.ts", status:"modified", binary:false, added:1, deleted:1}]);
      case "git.file":
        await options.sourceFileReady;
        if (options.sourceImage) return respond({kind:"image", mime:"image/png", data:options.sourceImage.toString("base64"), size:options.sourceImage.length});
        return respond({kind:"patch", patch:"diff --git a/file.ts b/file.ts\n--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-before\n+after\n"});

      case "logins.list":
        await options.providerListReady;
        return respond(logins);
      case "providers.update":
      case "logins.create":
      case "logins.update":
      case "logins.remove": {
        const login = logins.find(p => p.id === (params.loginId ?? params.providerId))!;
        let result: string | null = null;
        if (method === "providers.update") {
          for (const entry of logins) if (entry.providerId === login.id) entry.providerEnabled = Boolean(params.enabled);
        } else if (method === "logins.remove") {
          login.retired = true;
          login.available = false;
        } else {
          const next = method === "logins.create" ? {
            ...login, id:"managed-" + logins.length, kind:"managed" as const, enabled:true,
            name:login.providerName, customName:undefined, icon:undefined,
          } : login;
          if ("name" in params) {
            next.customName = String(params.name ?? "") || undefined;
            next.name = next.customName ?? login.providerName;
          }
          if ("icon" in params) next.icon = String(params.icon ?? "") || undefined;
          if ("enabled" in params) next.enabled = Boolean(params.enabled);
          if (next !== login) { logins.push(next); result = next.id; }
        }
        await Promise.all([...clients.keys()].filter(p => !p.isClosed()).map(p => send({
          type:"frame", frame:JSON.stringify({jsonrpc:"2.0", method:"logins.changed", params:{}}),
        }, p).catch(() => {})));
        return respond(result);
      }
      case "login.titleModel": {
        if (options.rejectTitleModel?.(String(params.loginId), params.model as string | undefined)) {
          return send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } }) });
        }
        const models = params.loginId === "claude" ? ["haiku", "sonnet"] : ["gpt-6-luna", "codex-test", "gpt-astra-6.3"];
        const selected = calls.findLast(call => call.method === method && call.params.loginId === params.loginId && call.params.model)?.params.model;
        return respond({ model: selected ?? models[0], models: models.map(id => ({ id, name: id })) });
      }
      case "login.details":
        if (options.failDetails === params.loginId) return reject("Catalog unreachable");
        await options.detailsReady;
        const mode = { id: "agentMode", command: "plan", name: "Plan mode", role: "mode", preferenceScope: "login", type: "select", toggleChoice: "plan", defaultValue: "agent",
          choices: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan", icon: "list-checks" }] };
        const modelOptions = (small = false) => [
          { id: "effort", command: "effort", name: "Effort", role: "reasoning", type: "select", defaultValue: "low",
            choices: [{ id: "low", name: "Low" }, ...(!small ? [{ id: "high", name: "High" }] : [])] },
          { id: "permissions", command: "permissions", name: "Permissions", role: "permissions", preferenceScope: "login", type: "select", defaultValue: "default",
            choices: [{ id: "default", name: "Default permissions", icon: "shield" }, ...(!small ? [{ id: "auto", name: "Auto-review", icon: "shield-check" }] : []),
              { id: params.loginId === "claude" ? "bypassPermissions" : "fullAccess", name: "Full access", icon: "shield-alert", caution: true,
                description: "Provider-managed restrictions still apply." },
              ...(params.loginId === "codex" ? [{ id: "profile:review", name: "Profile · review", hiddenFromPicker: true }] : [])],
            ...(params.loginId === "claude" && { overriddenBy: { id: "agentMode", value: "plan", label: "Plan permissions" } }) },
          { id: "speed", command: "speed", name: "Speed", role: "speed", type: "select", defaultValue: "normal",
            preferenceScope: options.sessionSpeed && params.loginId === "claude" ? "session" : "model", choices: [
            { id: "normal", name: "Normal", icon: "gauge" }, ...(!small ? [params.loginId === "codex" ? { id: "flex", name: "Flex", icon: "clock" } : { id: "fast", name: "Fast", icon: "zap" }] : [])] },
          mode,
          ...(options.advanced && !small && params.loginId === "claude" ? [{ id: "ultracode", command: "boost", type: "toggle", name: "Ultracode", icon: "code-xml", defaultValue: false }] : []),
        ];
        const details = { ...(options.parity && { capabilities: { steer: true, attachments: {nativeMimeTypes:["image/png"],fileReferences:true} } }), models: [{
          id: params.loginId === "claude" ? "sonnet" : "codex-test", name: params.loginId === "claude" ? "Sonnet" : "Codex model",
          options: modelOptions(), isDefault: true }, ...(params.loginId === "codex" ? [{ id: "codex-mini", name: "Codex mini", options: modelOptions(true), attachments: { nativeMimeTypes: [] } }] : [])] };
        if (params.loginId === "claude" && options.claudeDetailsReady) {
          // Hold the reply without blocking the transport from sending other requests.
          void options.claudeDetailsReady.then(() => respond(details));
          return;
        }
        return respond(details);
      case "login.usage.refresh":
        await usage(String(params.loginId), [{...weeklyQuota,used:80},{...weeklyQuota,used:93,bucket:{id:"opus",name:"Opus"}}], {
          resets:[{id:"all",label:"Full reset",description:"Refills your session and weekly limits.",count:2,expiresAt:new Date(Date.now() + 181_800_000).toISOString()},
            {id:"model",label:"Opus reset",description:"Refills only your Opus weekly limit.",count:1}],
        });
        return respond(null);
      case "login.usage.reset":
        await usage(String(params.loginId), [{...weeklyQuota,used:params.offer==="model"?80:0},{...weeklyQuota,used:0,bucket:{id:"opus",name:"Opus"}}]);
        return respond("reset");
      case "login.usage.watch":
        if (params.enabled) {
          await options.usageReady;
          await usage(String(params.loginId), options.singleQuota ? [{ ...weeklyQuota, used: 28 }] :
            [{ ...sessionQuota, used: 8 }, { ...weeklyQuota, used: 28 }]);
        }
        return respond(null);
      case "session.configure": {
        const patch = params.settings as {model?:string;options?:Record<string, string|boolean>};
        const settings = { ...patch, options: patch.model && patch.options ? patch.options : { ...session?.options as object, ...patch.options } };
        target!.summary = { ...session!, ...settings };
        await publish({ type: "session.settings", settings });
        return respond(target!.summary);
      }
      case "session.telemetry.watch":
        telemetryWatched = !!params.enabled;
        return respond(params.enabled ? telemetry : null);
      case "session.background.stop": return respond(null);
      case "connections.open": return respond({handle: "test-inspector"});
      case "connections.close": return respond(null);
      case "connections.read": return respond([
        {kind: "app", discovery: "ready", rows: [{id:"app",name:"Notion",source:"Codex Apps",status:"available"}]},
        {kind: "mcp", discovery: "ready", rows: [{id:"direct",name:"Notion",source:"Direct MCP",status:"needs-auth",actions:["signIn"]}]}
      ]);
      case "connections.action": return respond({authorizationUrl:"https://example.test/sign-in"});
      case "logins.signOut":
        auth = {status:"signed_out"};
        await send({type:"frame",frame:JSON.stringify({jsonrpc:"2.0",method:"login.auth.changed",params:{loginId:params.loginId,state:auth}})},sender);
        return respond(null);
      case "login.auth":
        if (params.action === "start") auth = { status: "signing_in" };
        if (params.action === "cancel") auth = { status: "signed_out" };
        if (params.action === "code" && params.code === "fixture-code") auth = { status: "signed_in" };
        return respond(auth);
      case "login.commands":
        return respond(commandOverrides.get(String(params.loginId ?? session?.loginId)) ?? ((params.loginId ?? session?.loginId) === "claude" ? [
          { kind: "native", id: "native:compact", name: "compact", description: "Reduce context", requiresSession: true },
          { kind: "skill", id: "skill:code-check", name: "code-check", description: "Check your project", argumentHint: "[file]" },
          { kind: "skill", id: "skill:login", name: "login", description: "Conflicting provider skill" },
        ] : [
          { kind: "skill", id: "skill:codex-skill", name: "codex-skill", description: "Use a Codex skill", argumentHint: "[task]" },
          { kind: "skill", id: "skill:clear", name: "clear", description: "A skill, not a new conversation" },
        ]));
      case "sessions.watch":
      case "session.markRead":
        return respond(null);
      case "sessions.list": {
        const all = [...sessions.values()].reverse().map(value => value.summary);
        const before = params.before as { id: string } | undefined;
        const offset = before ? all.findIndex(s => s.id === before.id) + 1 : 0;
        return respond(all.slice(offset, offset + Number(params.limit ?? 100)));
      }
      case "session.create": {
        const sessionId = String(params.sessionId);
        latest = sessions.get(sessionId) ?? { summary: { ...params, id: sessionId, loginId: String(params.loginId), cwd: String(params.cwd),
          status: "idle", turnId: null, createdAt: fixtureAt, updatedAt: fixtureAt }, sequence: 0, timeline: [], pendingRequests: [], queued: [] };
        sessions.set(sessionId, latest);
        if (loseCreateReceipt) {
          loseCreateReceipt = false;
          return send({ type: "closed" });
        }
        return respond(latest.summary);
      }
      case "session.history":
      case "session.subscribe": {
        if (method === "session.subscribe") await options.sessionSnapshotReady;
        const events = target!.timeline;
        const snapshot = projected.get(events) ?? projectConversation(events);
        projected.set(events, snapshot);
        const items = snapshot.filter(item => (params.before == null || item.sequence < Number(params.before)) && (params.after == null || item.sequence > Number(params.after)));
        const limit = Number(params.limit ?? options.history?.pageSize ?? items.length);
        const timeline = params.after == null ? items.slice(-limit) : items.slice(0, limit);
        const historyBefore = params.after == null && timeline.length < items.length ? timeline[0]!.sequence : null;
        if (method === "session.history") {
          await options.history?.ready;
          if (options.history?.fail) return send({ type: "frame", frame: JSON.stringify({
            jsonrpc: "2.0", id, error: { code: -32009, message: "History unavailable" },
          }) }, sender);
          if (options.history?.delayMs) await new Promise(resolve => setTimeout(resolve, options.history?.delayMs));
          return respond({timeline, historyBefore});
        }
        const finished = items.findLast(item => item.type === "session.status" && !item.completionDeferred && !item.overlapping &&
          (item.outcome === "completed" || item.outcome === "failed"));
        const latestFinishedTurn = finished?.type === "session.status" && finished.turnId
          ? { turnId: finished.turnId, sequence: finished.revision, outcome: finished.outcome } : undefined;
        const workState = events.findLast(event => event.workState)?.workState ?? "idle";
        return respond({ session, workState, sequence: target!.sequence, timeline, historyBefore, pendingRequests, queued, latestFinishedTurn,
          activeTurn: session?.turnId ? {id:session.turnId,startedAt: fixtureAt,phase:"running"} : undefined });
      }
      case "attachment.stage": return respond(attachment);
      case "attachment.upload": {
        if (Number(params.offset) + Buffer.from(String(params.data),"base64").length < Number(params.size)) return respond(null);
        const name = String(params.name);
        return respond({id:createHash("sha256").update(Buffer.from(String(params.data),"base64")).digest("hex"), name, mimeType:params.mimeType || (name.endsWith(".png") ? "image/png" : "application/octet-stream"), size:params.size});
      }
      case "attachment.upload.abort": return respond(null);
      case "html.preview.url": return respond({ url: "http://127.0.0.1:1420/html-preview" });
      case "session.file.url": {
        await options.fileReady;
        const name = String(params.source).split("/").at(-1)!;
        const mimeType = name === "clip" ? "video/webm" : name === "sound.wav" ? "audio/wav" : name === "report.bin" ? "application/octet-stream" : "image/png";
        return respond({url:(options.fileBase ?? "http://127.0.0.1:1420/fixture-media/") + name, mimeType});
      }
      case "attachment.url": {
        const file = params.file as Attachment;
        if (options.fileBase) return respond({url: new URL(file.name, options.fileBase).href});
        // Keep media loading separate from the RPC response, as in the desktop app.
        const extension = file.mimeType.startsWith("video/") ? "webm" : "png";
        return respond({url: new URL(`/test/fixtures/preview.${extension}`, page.url()).href});
      }
      case "session.item.text": {
        void options.streamingPage!(Number(params.offset)).then(result => result ? respond(result) :
          send({type:"frame", frame:JSON.stringify({jsonrpc:"2.0", id, error:{code:-32009, message:"No longer streaming"}})}));
        return;
      }
      case "session.item.read": {
        const bytes=Buffer.from(JSON.stringify(options.itemFields ?? {output:deferredOutput}));
        const offset=Number(params.offset);
        const result = {size:bytes.length,data:bytes.subarray(offset,offset+128*1024).toString("base64")};
        if (options.itemReadReady) {
          void options.itemReadReady.then(() => options.failItemRead
            ? send({type:"frame", frame:JSON.stringify({jsonrpc:"2.0", id, error:{code:-32009, message:"Item unavailable"}})})
            : respond(result));
          return;
        }
        return respond(result);
      }
      case "session.queue.withdraw":
      case "session.queue.remove":
        await publish({ type: "queue.changed", queued: queued.filter(item => item.clientMessageId !== params.clientMessageId) });
        return respond(null);
      case "session.queue.steer": {
        const item = queued.find(item=>item.clientMessageId===params.clientMessageId)!;
        await publish({type:"message.user",turnId:String(params.expectedTurnId),clientMessageId:item.clientMessageId,text:item.text,attachments:item.attachments,steering:{status:"pending"}});
        await publish({type:"message.delivery",turnId:String(params.expectedTurnId),clientMessageId:item.clientMessageId,steering:{status:"accepted"}});
        await publish({type:"queue.changed",queued:queued.filter(value=>value!==item)});
        return respond({turnId:params.expectedTurnId});
      }
      case "session.send":
      case "session.command": {
        const clientMessageId = String(params.clientMessageId);
        const receipt = receipts.get(clientMessageId);
        if (receipt) return respond({ turnId: receipt });
        const turnId = params.delivery === "steer" && session?.turnId ? session.turnId : `turn-${receipts.size + 1}`;
        receipts.set(clientMessageId, turnId);
        if (params.delivery === "queue" && session?.turnId) {
          await publish({ type: "queue.changed", queued: [...queued, { clientMessageId, turnId, text: String(params.text), attachments: params.attachments as Attachment[] | undefined,
            ...(method === "session.command" && {command:{id:String(params.commandId),args:parseSlash(String(params.text))!.args}}), ...(params.literal === true && {literal: true as const}) }] });
          return respond({ turnId });
        }
        if (params.delivery === "steer") {
          await publish({ type: "message.user", turnId, text: String(params.text), clientMessageId, steering: { status: "pending" } });
          await publish({ type: "message.delivery", turnId, clientMessageId, steering: { status: "accepted" } });
          return respond({ turnId });
        }
        await publish({ type: "session.status", status: "running", turnId });
        await publish({ type: "turn.phase", phase: "running", turnId, startedAt: fixtureAt });
        const text = String(params.text);
        await publish({ type: "message.user", turnId, text, ...(options.parity && { clientMessageId, attachments: params.attachments as Attachment[] | undefined }) });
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
        if (options.rejectDismiss && "cancel" in response) return reject("Dismiss failed");
        await options.responseReady;
        await publish({ type: "request.closed", requestId: String(params.requestId), resolution:"cancel" in response ? {status:"cancelled"} : {status:"answered",response} });
        if (request?.responseMode !== "message") await publish({ type: "session.status", status: "running", turnId: session!.turnId });
        return respond(null);
      }
      case "session.interrupt":
        for (const request of pendingRequests.filter(request => request.turnId === String(params.turnId))) {
          await publish({ type: "request.closed", requestId: request.id });
        }
        await publish({ type: "session.status", status: "idle", outcome: "interrupted", turnId: String(params.turnId) });
        return respond({ accepted: true });
      case "session.reopen":
        await publish({ type: "session.status", status: "idle", turnId: null });
        return respond(target!.summary);
      default:
        return respond(null);
    }
  });

  await host.addInitScript(({ desktop, label }) => {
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
        window: { getCurrentWindow: () => ({ label, setTitle: async () => {} }) },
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
  }, { desktop: !!options.desktop, label: options.windowWorkspace ?? "test-window" });

  return {
    nextSequence: () => latest!.sequence + 1,
    seedSession(summary: SessionSummary) {
      sessions.set(summary.id, { summary, sequence: 0, timeline: [], pendingRequests: [], queued: [] });
    },
    seedEvents(events: Iterable<SeedEvent>) {
      const target = latest!;
      target.timeline = [...target.timeline];
      for (const event of events) {
        if (event.type === "session.status" && !event.overlapping) {
          target.summary = {...target.summary, status: event.status, turnId: event.status === "idle" || event.status === "closed" ? null : event.turnId};
        }
        const base = {sessionId: target.summary.id, sequence: ++target.sequence, at: fixtureAt};
        target.timeline.push(event.type === "message.assistant"
          ? {...base, ...event, startSequence: base.sequence, startedAt: fixtureAt}
          : {...base, ...event});
      }
    },
    calls, emit, usage, boards, openedSignInPages, openedLinks, folderPicks: () => folderPicks,
    discoverHost(peer: PeerHost) {
      peers.push(peer);
      return send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "hosts.changed", params: {} }) });
    },
    async telemetry(patch: Partial<SessionTelemetry>) {
      telemetry = { ...telemetry, ...patch, revision: telemetry.revision + 1 };
      if (telemetryWatched && latest) await send({ type: "frame", frame: JSON.stringify({ jsonrpc: "2.0", method: "session.telemetry.changed", params: { sessionId: latest.summary.id, state: telemetry } }) });
    },
    disconnect: () => send({ type: "closed" }),
    dropReceipt: () => { loseNextReceipt = true; },
    dropCreateReceipt: () => { loseCreateReceipt = true; },
    setAuth: (value: ProviderAuthState) => { auth = value; },
    async showSignInPage(browserUrl: string, acceptsCode?: true) {
      // The UI shows its loading state before the start request reaches the daemon.
      await expect.poll(() => auth.status).toBe("signing_in");
      auth = { status: "signing_in", browserUrl, acceptsCode };
    },
    setCommands: (loginId: string, entries: ProviderCommand[]) => { commandOverrides.set(loginId, entries); },
  };
}

async function selectProvider(page: Page, loginId: string, effort = "Low") {
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("menuitemradio", { name: loginId === "Claude" ? "Sonnet" : "Codex model", exact: true }).click();
  await page.getByRole("dialog", { name: "Effort" }).getByRole("menuitemradio", { name: effort, exact: true }).click();
}

async function providerSettings(page: Page) {
  const [settings] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: "Settings", exact: true }).click(),
  ]);
  await settings.getByRole("button", { name: "Providers", exact: true }).click();
  return settings;
}

function composer(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

function sendButton(page: Page) {
  return page.getByRole("button", { name: "Send", exact: true });
}

test("the agent transcript and composer repaint when every color token changes", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Show output");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "code", startSequence: 5, startedAt: startAt,
    text: "A **formatted** example.\n\n```text\nconst value = 42;\n```" });
  await expect(page.locator(".agent-code code")).toContainText("const value = 42;");
  await daemon.emit({ type: "session.status", status: "idle", turnId: "turn-1" });
  await expect(sendButton(page)).toBeVisible();
  await page.mouse.move(0, 0);
  await expectThemeRepaint(page);
  await daemon.emit({ type: "request.opened", request: { id: "theme-form", turnId: null, kind: "form",
    title: "Connector", description: "Choose a value", fields: [{ id: "enabled", type: "boolean", label: "Enabled", required: true }] } });
  const field = page.getByRole("combobox", { name: "Enabled" });
  await field.focus();
  const text = await field.evaluate(element => getComputedStyle(element).color);
  await expect(field).toHaveCSS("outline-color", text);
});

test("browser sign-in shows centered instructions until the login completes", async ({ page }) => {
  const daemon = await agentDaemon(page);
  daemon.setAuth({status: "signed_out"});
  await page.goto("/");
  await page.getByRole("banner").getByRole("button", {name: "Sign in to Claude Code"}).click();
  const dialog = page.getByRole("dialog", {name: "Sign in to Claude Code"});
  await expect(dialog.getByRole("status", {name: "Preparing sign-in"})).toBeVisible();
  const bounds = await dialog.boundingBox();
  const browserUrl = "https://example.test/sign-in";
  await daemon.showSignInPage(browserUrl);
  const instructions = dialog.getByRole("status");
  await expect(instructions).toContainText("Complete sign-in in your browser.");
  await expect(instructions).toContainText("This window will close automatically.");
  await expect(instructions).toHaveCSS("text-align", "center");
  await expect(dialog.getByLabel("Verification code")).toBeHidden();
  await expect(dialog.getByRole("button", {name: "Verify"})).toHaveCount(0);
  expect(await dialog.boundingBox()).toEqual(bounds);
  await dialog.getByRole("button", {name: "Open sign-in page"}).click();
  await expect.poll(() => daemon.openedSignInPages).toEqual([browserUrl]);
  daemon.setAuth({status: "signed_in"});
  await expect(dialog).toHaveCount(0);
});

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
  const surfaceRadius = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--radius-surface").trim());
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
  await expect(dialog.getByText("Complete sign-in in your browser.")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
  await expect(dialog).toHaveCSS("border-radius", surfaceRadius);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => daemon.calls.filter(({ method, params }) =>
    method === "login.auth" && params.action === "cancel").length).toBe(1);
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
    method === "login.auth" && params.action === "status").length;
  await page.clock.pauseAt(new Date("2026-01-01T01:00:00Z"));
  const previousPolls = statusPolls();
  const authUrl = "https://claude.com/cai/oauth/authorize?state=fixture";
  await daemon.showSignInPage(authUrl, true);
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
  await expect(dialog.getByRole("status")).toHaveCount(0);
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
  await expect(sent.locator(".agent-message-content")).toHaveCSS("border-radius", surfaceRadius);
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
  await selectCheckout(page);
  const message = composer(page);
  await expect(message).toBeFocused();
  await message.fill("/co");
  await expect(page.getByRole("option", { name: /code-check/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /compact/ })).toHaveCount(0);
  await message.fill("/log");
  await expect(page.getByRole("option", { name: /login/ })).toHaveCount(2);
  await expect(page.getByRole("option", { name: /\/skill:login/ })).toBeVisible();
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
    .toMatchObject({ sessionId: daemon.calls.find(c => c.method === "session.create")?.params.sessionId, commandId: "skill:codex-skill", text: "/codex-skill triage tests" });
  expect(daemon.calls.some(({ method }) => method === "session.send")).toBe(false);
});

test("adapter commands use the same toggles, overrides and pickers without sending prompts", async ({page}) => {
  const daemon = await agentDaemon(page, {advanced:true});
  daemon.setCommands("claude", [
    {kind:"native", id:"native:plan", name:"plan", description:"Native plan"},
    {kind:"skill", id:"skill:plan", name:"plan", description:"Plan skill"},
  ]);
  await page.goto("/");
  const message = composer(page);
  const run = async (name: string) => {
    await message.fill("/" + name);
    await message.press("Enter");
    await expect(message).toHaveValue("");
  };
  await expect(page.getByRole("button", {name:"Plan mode"})).toBeVisible();
  await message.fill("/plan");
  await expect(page.getByRole("option", {name:/\/provider:plan/})).toBeVisible();
  await expect(page.getByRole("option", {name:/\/skill:plan/})).toBeVisible();
  await message.press("Enter");
  await expect(page.getByRole("button", {name:"Plan mode", pressed:true})).toBeVisible();
  await expect(message).toBeFocused();
  await message.fill("/permissions");
  await expect(page.getByRole("option", {name:/permissions/})).toHaveCount(0);
  await run("plan");
  await run("permissions");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", {name:"Permissions: Auto-review"})).toBeVisible();
  await run("speed");
  await page.keyboard.type("fast");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", {name:"Speed: Fast"})).toBeVisible();
  await message.fill("/boo");
  await message.press("Tab");
  await expect(message).toHaveValue("/boost");
  await expect(page.getByRole("button", {name:"Ultracode", pressed:false})).toBeVisible();
  await message.fill("/boo");
  await message.press("ArrowDown");
  await message.press("Enter");
  await expect(page.getByRole("button", {name:"Ultracode", pressed:true})).toBeVisible();
  await run("connections");
  await expect(page.getByRole("dialog", {name:"Connections"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(message).toBeFocused();
  await run("model");
  await page.keyboard.type("codex model");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", {name:"Effort"})).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", {name:"Model: Codex model Low"})).toBeVisible();
  await message.fill("/boost");
  await expect(page.getByRole("option", {name:/boost/})).toHaveCount(0);
  await run("effort");
  await page.keyboard.type("hi");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", {name:"Model: Codex model High"})).toBeVisible();
  await expect(message).toBeFocused();
  expect(daemon.calls.filter(c => c.method.startsWith("session."))).toEqual([]);
});

test("in-session option commands configure exactly once and reject arguments", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const message = composer(page);
  await message.fill("Work");
  await message.press("Enter");
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await message.fill("/plan later");
  await message.press("Enter");
  await expect(page.getByText("/plan takes no arguments.")).toBeVisible();
  await message.fill("/plan");
  await message.press("Enter");
  await expect(page.getByRole("button", {name:"Plan mode", pressed:true})).toBeVisible();
  await message.fill("/speed");
  await message.press("Enter");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", {name:"Speed: Flex"})).toBeVisible();
  expect(daemon.calls.filter(c => c.method === "session.configure").map(c => c.params.settings))
    .toEqual([{options:{agentMode:"plan"}}, {options:{speed:"flex"}}]);
  expect(daemon.calls.filter(c => c.method === "session.send")).toHaveLength(1);
  expect(daemon.calls.some(c => c.method === "session.command" || c.method === "session.steer")).toBe(false);
});

test("command catalog reserves real names, resolves aliases deterministically and searches original names", () => {
  const native: ProviderCommand[] = [
    { kind: "native", id: "native:help", name: "help", description: "Native help", aliases: ["h", "folder"] },
    { kind: "native", id: "native:qualified", name: "provider:help", description: "Real qualified name" },
    { kind: "native", id: "native:suffix", name: "provider:help:2", description: "Real suffixed name" },
    { kind: "skill", id: "skill:HeLp", name: "HeLp", description: "Same name, different case" },
    { kind: "skill", id: "skill:clear", name: "clear", description: "User skill" },
  ];
  const catalog = resolveCommands(fixtureActions, native);
  const lookup = (name: string) => lookupCommand(catalog, name);
  expect(lookup("help")?.id).toBe("app:help");
  expect(lookup("provider:help")?.id).toBe("native:qualified");
  expect(lookup("provider:help:2")?.id).toBe("native:suffix");
  expect(lookup("provider:help:3")?.id).toBe("native:help");
  expect(lookup("h")?.id).toBe("native:help");
  expect(lookup("folder")?.id).toBe("app:folder");
  expect(lookup("skill:help")?.id).toBe("skill:HeLp");
  expect(lookup("clear")?.id).toBe("app:freshChat");
  expect(lookup("skill:clear")?.id).toBe("skill:clear");
  expect(searchCommands(catalog, "cle").map(command => command.id)).toEqual(["app:freshChat", "skill:clear"]);
  expect(searchCommands(catalog, "hel").map(command => command.id)).toContain("native:help");
  const aliases = catalog.flatMap(command => command.spellings);
  expect(new Set(aliases).size).toBe(aliases.length);
  const spellings = (items: ReturnType<typeof resolveCommands>) => Object.fromEntries(items.map(command => [command.key, command.spellings]));
  expect(spellings(resolveCommands(fixtureActions, [...native].reverse()))).toEqual(spellings(catalog));
  // A provider opting out of the action keeps its original command.
  expect(lookupCommand(resolveCommands([], [{ kind: "native", id: "native:clear", name: "clear", description: "Native reset" }]), "clear")?.id).toBe("native:clear");
});

test("selected and restored queued commands retain their native identity across catalog changes and reload", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  const skill: ProviderCommand = { kind: "skill", id: "skill:clear", name: "clear", description: "User skill", argumentHint: "[task]" };
  daemon.setCommands("codex", [skill]);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const message = composer(page);
  await message.fill("Keep working");
  await sendButton(page).click();
  await expect(message).toHaveValue("");
  await message.fill("/cl");
  await page.getByRole("option", { name: /^\/skill:clear/ }).click();
  await expect(message).toHaveValue("/skill:clear ");
  await message.pressSequentially("task");
  // A newly discovered command claims the old spelling; the saved selection must not change identity.
  daemon.setCommands("codex", [skill, { kind: "native", id: "native:literal", name: "skill:clear", description: "Another command" }]);
  await page.reload();
  await expect(message).toHaveValue("/skill:clear task");
  await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeEnabled();
  await message.press("Enter");
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toContainText("/skill:clear task");
  expect(daemon.calls.find(call => call.method === "session.command")?.params).toMatchObject({ commandId: "skill:clear", text: "/skill:clear task" });
  await page.getByRole("button", { name: "Return to composer" }).click();
  await expect(message).toHaveValue("/skill:clear task");
  await page.reload();
  await expect(message).toHaveValue("/skill:clear task");
  await expect(page.getByRole("button", { name: "Queue follow-up", exact: true })).toBeEnabled();
  await message.press("Enter");
  await expect(page.getByRole("region", { name: "Queued follow-ups" })).toContainText("/skill:clear task");
  const commands = daemon.calls.filter(call => call.method === "session.command");
  expect(commands.map(call => call.params.commandId)).toEqual(["skill:clear", "skill:clear"]);
});

test("resume searches titled chats and orders all pages by activity across folders", async ({ page }) => {
  const daemon = await agentDaemon(page);
  const lastUpdate = "2026-03-01T09:00:00.000Z";
  for (let i = 0; i < 105; i++) {
    const createdAt = new Date(Date.parse(startAt) + i * 1000).toISOString();
    daemon.seedSession({ id: "chat-" + i, title: i === 0 ? "Refresh animation" : i === 104 ? undefined : "Task " + i,
      cwd: i === 104 ? "C:/other" : directory, loginId: "codex", model: "codex-test",
      createdAt, updatedAt: i === 0 ? lastUpdate : createdAt, status: "idle", turnId: null });
  }
  await page.goto("/");
  const input = composer(page);
  const recent = page.getByRole("dialog", { name: "Recent sessions" });
  const items = recent.getByRole("menuitem");
  const open = async () => {
    await input.fill("/resume");
    await input.press("Enter");
    await expect(items.first()).toHaveAccessibleName(/Refresh animation.*checkout.*Codex/);
  };
  await open();
  await expect(items.first().locator("time")).toHaveAttribute("datetime", lastUpdate);
  await expect(items.nth(1)).toHaveAccessibleName(/Untitled chat.*other/);
  await expect(items.nth(2)).toHaveAccessibleName(/Task 103.*checkout/);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await recent.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/resume.png" });
  await expect(items).toHaveCount(100);
  await recent.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(items).toHaveCount(105);
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await open();
  await page.keyboard.type("other");
  await expect(items).toHaveCount(1);
  await recent.getByRole("textbox").fill("animation");
  await expect(items).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(recent).toHaveCount(0);
  await expect.poll(() => daemon.calls.some(c => c.method === "session.subscribe" && c.params.sessionId === "chat-0")).toBe(true);
});

test("clear leaves a shared conversation and its work intact, and the next prompt creates a fresh session", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("/folder");
  await composer(page).press("Enter");
  await selectCheckout(page);
  await expect(page.getByRole("button", { name: "Folder: checkout" })).toBeVisible();
  await composer(page).fill("Original conversation");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Original conversation");
  const original = daemon.calls.find(call => call.method === "session.create")!.params;
  await expect(composer(page)).toHaveValue("");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  await composer(page).nth(1).fill("/resume");
  await composer(page).nth(1).press("Enter");
  await page.getByRole("dialog", { name: "Recent sessions" }).getByRole("menuitem", { name: /Codex · running/ }).click();
  const left = page.locator(".agent-window").first();
  const right = page.locator(".agent-window").last();
  await expect(right.getByRole("article", { name: "You" })).toHaveText("Original conversation");
  await daemon.emit({ type: "queue.changed", queued: [{ clientMessageId: "queued", turnId: "queued-turn", text: "Queued work" }] });
  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await daemon.emit({ type: "request.opened", request: { kind: "approval", id: "pending", turnId: "turn-1", title: "Review work",
    choices: [{ id: "allow", label: "Approve once", effect: "allow", scope: "once" }] } });
  await expect(right.getByRole("region", { name: "Approval request" })).toBeVisible();
  const message = left.getByRole("textbox", { name: "Message" });
  await message.fill("/cl");
  await expect(left.getByRole("option", { name: /\/skill:clear/ })).toBeVisible();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ scale: "css", path: `${process.env.UNIMUX_VISUAL_AUDIT_DIR}/slash-conflicts-${test.info().project.name}.png` });
  await left.getByRole("option", { name: /^\/clear Unimux/ }).click();
  await expect(message).toHaveValue("/clear");
  await message.press("Enter");
  await expect(message).toHaveValue("");
  await expect(left.getByRole("article", { name: "You" })).toHaveCount(0);
  await expect(left.getByText("Previous conversation was left active. Use /resume to return.")).toBeVisible();
  await expect(right.getByRole("article", { name: "You" })).toHaveText("Original conversation");
  await expect(right.getByRole("region", { name: "Approval request" })).toBeVisible();
  await expect(right.getByText("Queued work", { exact: true })).toBeVisible();
  await expect(left.getByRole("button", { name: "Folder: checkout" })).toBeVisible();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ scale: "css", path: `${process.env.UNIMUX_VISUAL_AUDIT_DIR}/cleared-pane-${test.info().project.name}.png` });
  await message.fill("/clear");
  await message.press("Enter");
  await expect(message).toHaveValue("");
  expect(daemon.calls.filter(call => call.method === "session.create")).toHaveLength(1);
  await page.reload();
  await expect(left.getByRole("article", { name: "You" })).toHaveCount(0);
  await expect(right.getByRole("region", { name: "Approval request" })).toBeVisible();
  await message.fill("Fresh prompt");
  await left.getByRole("button", { name: "Send", exact: true }).click();
  await expect(left.getByRole("article", { name: "You" })).toHaveText("Fresh prompt");
  const creates = daemon.calls.filter(call => call.method === "session.create");
  expect(creates).toHaveLength(2);
  expect(creates[1]!.params.sessionId).not.toBe(original.sessionId);
  expect(creates[1]!.params).toMatchObject({ loginId: original.loginId, cwd: original.cwd, model: original.model, options: original.options });
  await expect(right.getByRole("article", { name: "You" })).toHaveText("Original conversation");
  await expect(right.getByRole("region", { name: "Approval request" })).toBeVisible();
  expect(daemon.calls.filter(call => ["session.command", "session.close", "session.interrupt", "session.respond", "session.queue.remove"].includes(call.method))).toHaveLength(0);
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
  const flex = page.getByRole("button", { name: "Speed: Flex" });
  await flex.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Speed: Flex");
  await expect(flex).toHaveText("");
  await expect(flex.locator(".lucide-clock")).toBeVisible();
  await pick("Permissions", "Auto-review");
  await page.getByRole("button", { name: "Plan mode", pressed: false }).click();
  await composer(page).fill("First turn");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  expect(daemon.calls.find(c => c.method === "session.create")?.params).toMatchObject({
    loginId: "codex", model: "codex-test", options: { effort: "high", speed: "flex", permissions: "auto", agentMode: "plan" } });
  const settings = await providerSettings(page);
  const codex = settings.getByRole("checkbox", { name: "Codex", exact: true });
  await codex.click();
  await expect(codex).not.toBeChecked();
  await settings.close();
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
  await page.getByRole("button", { name: "Plan mode", pressed: true }).click();
  await expect(page.getByRole("button", { name: "Plan mode", pressed: false })).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("button", { name: "Model: Sonnet Low" })).toBeVisible();
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await expect(page.getByRole("button", { name: "Model: Sonnet Low" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("progressbar", { name: "Codex Weekly usage" })).toHaveCount(0);
});

test("retiring a model cannot transfer its Fast and effort preferences to a replacement", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Model: Sonnet Low" })).toBeVisible();
  await page.evaluate(cwd => localStorage.setItem("unimux.lastAgentConfiguration", JSON.stringify({
    loginId: "claude", model: "retired", cwd, options: { speed: "fast", effort: "high", permissions: "auto" },
  })), directory);
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await expect(page.getByRole("button", { name: "Model: Sonnet Low" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Speed: Normal" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Permissions: Auto-review" })).toBeVisible();
  await composer(page).fill("new model");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("new model");
  expect(daemon.calls.find(c => c.method === "session.create")?.params).toMatchObject({
    loginId: "claude", model: "sonnet", options: { speed: "normal", effort: "low", permissions: "auto" },
  });
});

test("session-only options stay in the draft and session but reset on new tabs and clear", async ({ page }) => {
  const daemon = await agentDaemon(page, { sessionSpeed: true });
  await page.goto("/");
  await selectProvider(page, "Claude", "High");
  const normal = page.getByRole("button", { name: "Speed: Normal" });
  const fast = page.getByRole("button", { name: "Speed: Fast" });
  await normal.click();
  await page.getByRole("menuitemradio", { name: "Fast" }).click();
  await composer(page).fill("isolated fixture");
  await page.reload();
  await expect(fast).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("button", { name: "Model: Sonnet High" })).toBeVisible();
  await expect(normal).toBeVisible();
  await page.getByRole("tab").first().click();
  await expect(fast).toBeVisible();
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("isolated fixture");
  expect(daemon.calls.find(c => c.method === "session.create")?.params.options).toMatchObject({ speed: "fast" });
  await expect(fast).toBeVisible();
  await composer(page).fill("/clear");
  await composer(page).press("Enter");
  await expect(normal).toBeVisible();
  await expect(page.getByRole("button", { name: "Model: Sonnet High" })).toBeVisible();
  await selectProvider(page, "Codex");
  await selectProvider(page, "Claude");
  await expect(normal).toBeVisible();
  const remembered = await page.evaluate(() => JSON.parse(localStorage.getItem("unimux.lastAgentConfiguration")!));
  expect(remembered.options).not.toHaveProperty("speed");
});

test("Claude Plan owns permissions and leaving it restores the draft's choice", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Claude");
  await page.getByRole("button", { name: /^Permissions:/ }).click();
  await page.getByRole("menuitemradio", { name: "Auto-review" }).click();
  await page.getByRole("button", { name: "Plan mode", pressed: false }).click();
  await expect(page.getByRole("button", { name: "Permissions: Plan permissions" })).toBeDisabled();
  await page.getByRole("button", { name: "Plan mode", pressed: true }).click();
  await expect(page.getByRole("button", { name: "Permissions: Auto-review" })).toBeEnabled();
});

test("a saved permission profile stays active without appearing in the picker", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.addInitScript(cwd => localStorage.setItem("unimux.lastAgentConfiguration", JSON.stringify({
    loginId: "codex", model: "codex-test", cwd, options: { permissions: "profile:review" },
  })), directory);
  await page.goto("/");
  const permission = page.getByRole("button", { name: "Permissions: Profile · review" });
  await permission.click();
  await expect(page.getByRole("menuitemradio", { name: "Default permissions" })).toBeFocused();
  await expect(page.getByRole("menuitemradio", { name: /Profile/ })).toHaveCount(0);
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(permission).toBeFocused();
  await composer(page).fill("Keep the saved profile");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  expect(daemon.calls.find(call => call.method === "session.create")?.params).toMatchObject({
    options: { permissions: "profile:review" },
  });
});

for (const [loginId, nativeMode] of [["Claude", "bypassPermissions"], ["Codex", "fullAccess"]] as const) {
  test(`${loginId} Full access uses the provider catalog and can be changed back to default`, async ({ page }) => {
    const daemon = await agentDaemon(page);
    await page.goto("/");
    await selectProvider(page, loginId);
    const permission = page.getByRole("button", { name: "Permissions: Default permissions" });
    await permission.click();
    const full = page.getByRole("menuitemradio", { name: "Full access" });
    await expect(full).not.toBeChecked();
    await expect(full.locator(".lucide-shield-alert")).toHaveCount(1);
    await full.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Provider-managed restrictions still apply.");
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ scale: "css", path: `${process.env.UNIMUX_VISUAL_AUDIT_DIR}/${loginId.toLowerCase()}-permissions.png` });
    await full.click();
    const selected = page.getByRole("button", { name: "Permissions: Full access" });
    await expect(selected).toBeVisible();
    await selected.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Permissions: Full access");
    await expect(selected.locator("svg.lucide-shield-alert")).toHaveCount(1);
    await page.reload();
    await expect(selected).toBeVisible();
    await composer(page).fill("Fixture");
    await composer(page).press("Enter");
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    expect(daemon.calls.find(call => call.method === "session.create")?.params).toMatchObject({ options: { permissions: nativeMode } });
    await selected.click();
    await page.getByRole("menuitemradio", { name: "Default permissions" }).click();
    await expect(permission).toBeVisible();
    expect(daemon.calls.find(call => call.method === "session.configure")?.params).toMatchObject({ settings: { options: { permissions: "default" } } });
  });
}

test("the first send keeps the composer steady through subscription and catalog refresh", async ({ page }) => {
  const snapshot = Promise.withResolvers<void>();
  const details = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  const options = { parity: true, sessionSnapshotReady: snapshot.promise, sendReceipt: receipt.promise,
    detailsReady: undefined as Promise<void> | undefined };
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await selectProvider(page, "Codex", "High");
  const field = composer(page);
  const model = page.getByRole("button", { name: "Model: Codex model High" });
  await field.fill("Start a run");
  await expect(model).toBeVisible();
  await expect(sendButton(page)).toBeEnabled();
  const before = daemon.calls.length;
  options.detailsReady = details.promise;
  const monitor = await page.locator(".agent-dock").evaluateHandle(dock => {
    const height = dock.getBoundingClientRect().height;
    const changes = new Set<string>();
    const observer = new MutationObserver(() => changes.add("footer loading"));
    observer.observe(dock.querySelector(".agent-composer-tools")!, { attributes: true, attributeFilter: ["data-loading"] });
    let frame: number;
    function sample() {
      const model = dock.querySelector('[aria-label="Model: Codex model High"]');
      if (!model || getComputedStyle(model).visibility !== "visible") changes.add("model hidden or changed");
      else if (getComputedStyle(model).opacity !== "1") changes.add("model dimmed");
      if (dock.getBoundingClientRect().height !== height) changes.add("dock resized");
      if (!dock.querySelector("textarea:focus")) changes.add("focus lost");
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); return [...changes]; };
  });
  try {
    await field.press("Enter");
    await expect.poll(() => daemon.calls.some(c => c.method === "session.subscribe")).toBe(true);
    await expect(sendButton(page)).toBeDisabled();
    await expect(field).toHaveValue("Start a run");
    snapshot.resolve();
    await expect.poll(() => daemon.calls.slice(before).some(c => c.method === "login.details" || c.method === "session.send")).toBe(true);
    await expect(model).toBeVisible();
    details.resolve();
    await expect(page.getByRole("article", { name: "You" })).toHaveText("Start a run");
    receipt.resolve();
    await expect(field).toHaveValue("");
    await expect(model).toBeEnabled();
    expect(await monitor.evaluate(stop => stop())).toEqual([]);
  } finally { snapshot.resolve(); details.resolve(); receipt.resolve(); }
});

test("a fresh draft can retry the only installed provider when its catalog fails", async ({ page }) => {
  const options: { failDetails?: string; unavailableLogin: string } = { failDetails: "codex", unavailableLogin: "claude" };
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await composer(page).fill("Use the installed provider");
  await expect(page.getByText("Model catalog unavailable.")).toBeVisible();
  await expect(sendButton(page)).toBeDisabled();
  options.failDetails = undefined;
  await page.getByRole("button", { name: "Retry models" }).click();
  await expect(sendButton(page)).toBeEnabled();
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Use the installed provider");
  expect(daemon.calls.find(c => c.method === "session.create")?.params.loginId).toBe("codex");
  expect(daemon.calls.some(c => c.method === "login.details" && c.params.loginId === "claude")).toBe(false);
});

test("a saved login with a failed catalog can retry without losing the draft or switching providers", async ({ page }) => {
  const options: { failDetails?: string } = {};
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("Keep this on Codex");
  options.failDetails = "codex";
  await page.reload();
  await expect(composer(page)).toHaveValue("Keep this on Codex");
  await expect(sendButton(page)).toBeDisabled();
  await expect(page.getByText("Model catalog unavailable.")).toBeVisible();
  const reads = () => daemon.calls.filter(c => c.method === "login.details" && c.params.loginId === "claude").length;
  const before = reads();
  options.failDetails = undefined;
  await page.getByRole("button", { name: "Retry models" }).click();
  await expect(sendButton(page)).toBeEnabled();
  expect(reads()).toBe(before);
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Keep this on Codex");
  expect(daemon.calls.find(c => c.method === "session.create")?.params.loginId).toBe("codex");
});

test("a fresh draft cannot send through whichever login finishes loading first", async ({page}) => {
  const slow = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { claudeDetailsReady: slow.promise });
  try {
    await page.goto("/");
    await expect.poll(() => daemon.calls.some(c => c.method === "login.details" && c.params.loginId === "codex")).toBe(true);
    await composer(page).fill("Wait for my default");
    await expect(page.locator(".agent-composer-tools")).toHaveCSS("visibility", "hidden");
    await expect(page.locator(".agent-send-button")).toBeDisabled();
    await composer(page).press("Enter");
    expect(daemon.calls.some(c => c.method === "session.create")).toBe(false);
  } finally { slow.resolve(); }
  await expect(page.getByRole("button", { name: /^Model: Sonnet/ })).toBeVisible();
  await expect(composer(page)).toHaveValue("Wait for my default");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Wait for my default");
  await expect.poll(() => daemon.calls.find(c => c.method === "session.create")?.params.loginId).toBe("claude");
});

test("the composer reserves its footer until the saved session controls are ready", async ({page}) => {
  const options: { providerListReady?: Promise<void>; detailsReady?: Promise<void> } = {};
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await selectProvider(page, "Codex", "High");
  const field = composer(page);
  await field.fill("Start a run");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toHaveText("Start a run");
  await field.fill("Saved draft");

  const list = Promise.withResolvers<void>();
  const details = Promise.withResolvers<void>();
  options.providerListReady = list.promise;
  options.detailsReady = details.promise;
  const catalogReads = () => daemon.calls.filter(c => c.method === "login.details").length;
  const before = catalogReads();
  const footer = page.locator(".agent-composer-tools");
  const bounds = () => page.locator(".agent-composer").boundingBox();
  try {
    await page.reload();
    await expect(field).toHaveValue("Saved draft");
    await expect(page.getByRole("article", {name: "You"})).toHaveText("Start a run");
    await expect(footer).toHaveCSS("visibility", "hidden");
    await field.fill("Edited while loading");
    const reserved = await bounds();
    list.resolve();
    await expect.poll(catalogReads).toBeGreaterThan(before);
    await expect(footer).toHaveCSS("visibility", "hidden");
    details.resolve();
    await expect(footer.getByRole("button", {name: "Model: Codex model High"})).toBeVisible();
    await expect(footer.getByRole("button", {name: "Steer", exact: true})).toBeVisible();
    await expect(field).toHaveValue("Edited while loading");
    expect(await bounds()).toEqual(reserved);
  } finally { list.resolve(); details.resolve(); }
});

test("picker search starts on typing, resets the active row and commits only after effort", async ({page}) => {
  // The desktop app supports macOS versions with WebKit older than Safari 17.4.
  await page.addInitScript(() => { Reflect.deleteProperty(Map, "groupBy"); });
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const model = page.getByRole("button", {name:/^Model:/});
  await model.click();
  const rows = page.getByRole("menuitemradio");
  const search = page.getByRole("textbox", {name:"Search model"});
  await expect(search).toBeHidden();
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.type("codex");
  await expect(search).toHaveValue("codex");
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await expect(rows.last()).toHaveAttribute("data-active", "true");
  await page.keyboard.type(" ");
  await expect(rows.first()).toHaveAttribute("data-active", "true");
  await page.keyboard.type("z");
  await expect(page.getByText("No matching choices")).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", {name:"Search effort"})).toBeHidden();
  await expect(rows.first()).toBeFocused();
  await expect(model).toHaveAccessibleName(/Sonnet/);
  await page.keyboard.type("high");
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(model).toHaveAccessibleName("Model: Codex model High");
  await expect(composer(page)).toBeFocused();
  await model.click();
  await expect(rows.first()).toBeFocused();
  await expect(page.getByRole("menuitemradio", {name:"Codex model"})).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(model).toBeFocused();
  expect(daemon.calls.some(call => call.method.startsWith("session."))).toBe(false);
});

test("the model picker keeps its search and focus when another pane scrolls to preserve its reading position", async ({ page }) => {
  const daemon = await agentDaemon(page, { desktop: true });
  await page.goto("/");
  await composer(page).fill("Long conversation\n".repeat(120));
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const other = page.locator(".agent-window[data-active=false]");
  const transcript = other.getByRole("region", { name: "Conversation" });
  await transcript.evaluate(el => { el.scrollTop = -360; });
  await expect(transcript).toHaveJSProperty("scrollTop", -360);
  const trigger = page.locator(".agent-window[data-active=true]").getByRole("button", { name: /^Model:/ });
  await trigger.click();
  const search = page.getByRole("textbox", { name: "Search model" });
  await page.keyboard.type("Son");
  await daemon.emit({ type: "request.opened", request: {
    kind: "approval", id: "first", turnId: "turn-1", title: "Approve change",
    choices: [{ id: "allow", label: "Approve once", effect: "allow", scope: "once" }],
  } });
  await expect(page.locator('[data-attention="unread"]')).toBeVisible();
  await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBeLessThan(-360);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Son");
  await page.getByRole("menuitemradio", { name: "Sonnet", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Effort" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("an anchored picker follows its trigger until the trigger scrolls out of view", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/settings.html#agents");
  const region = page.locator(".settings-page");
  await region.locator(".settings-section").evaluate(el => { el.style.minHeight = "150vh"; });
  const trigger = page.getByRole("button", { name: "Claude Code title model" });
  await trigger.click();
  const picker = page.getByRole("dialog", { name: "Claude Code title model" });
  await expect(picker).toHaveCSS("opacity", "1");
  const start = (await picker.boundingBox())!;
  await region.evaluate(el => { el.scrollTop = 30; });
  await expect.poll(async () => (await picker.boundingBox())?.y).toBeCloseTo(start.y - 30, 0);
  await expect(picker.getByRole("menuitemradio").first()).toBeFocused();
  await region.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(trigger).not.toBeInViewport();
  await expect(picker).toHaveCount(0);
});

test("a link context menu dismisses on its own transcript scroll and ignores unrelated scrolling", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("History\n".repeat(100));
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "response", delta: "[Docs](https://example.com)" });
  await composer(page).fill("Draft\n".repeat(50));
  const link = page.getByRole("link", { name: "Docs" });
  // The icon can change from a placeholder to a favicon on pointer entry.
  await link.getByText("Docs", { exact: true }).click({ button: "right" });
  const action = page.getByRole("menuitem", { name: "Open in browser" });
  await expect(action).toBeFocused();
  await composer(page).evaluate(el => new Promise<void>(resolve => {
    el.addEventListener("scroll", () => requestAnimationFrame(() => resolve()), { once: true });
    el.scrollTop = el.scrollTop ? 0 : el.scrollHeight;
  }));
  await expect(action).toBeFocused();
  await page.getByRole("region", { name: "Conversation" }).evaluate(el => { el.scrollTop = -10; });
  await expect(action).toHaveCount(0);
});

test("the model picker shows only a message when no providers are selected", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  const settings = await providerSettings(page);
  await settings.getByRole("checkbox", { name: "Claude Code" }).click();
  await expect(settings.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();
  await settings.getByRole("checkbox", { name: "Codex" }).click();
  await expect(settings.getByRole("checkbox", { name: "Codex" })).not.toBeChecked();
  await settings.close();

  const trigger = page.getByRole("button", { name: /^Model:/ });
  await trigger.click();
  const picker = page.getByRole("dialog", { name: "Model", exact: true });
  await expect(picker).toHaveText("No providers selected");
  await expect(picker.getByRole("button")).toHaveCount(0);
  await expect(picker.getByRole("textbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("new Agent tabs inherit their source settings while new workspaces use the last send", async ({ page }) => {
  const daemon = await agentDaemon(page, { advanced: true });
  await page.goto("/");
  await selectProvider(page, "Claude", "High");
  await page.getByRole("button", { name: "Folder: ~" }).click();
  await selectCheckout(page);
  await page.getByRole("button", { name: /^Permissions:/ }).click();
  await page.getByRole("menuitemradio", { name: "Auto-review" }).click();
  await page.getByRole("button", { name: /^Speed:/ }).click();
  await page.getByRole("menuitemradio", { name: "Fast" }).click();
  await page.getByRole("button", { name: "Plan mode" }).click();
  await page.getByRole("button", { name: "Ultracode" }).click();
  await composer(page).fill("Private draft");

  const active = page.locator('.agent-window[data-active="true"]');
  await page.keyboard.press("ControlOrMeta+d");
  await expect(active.getByRole("textbox", { name: "Message" })).toHaveValue("");
  await expect(active.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await expect(active.getByRole("button", { name: "Ultracode", pressed: true })).toBeVisible();
  await active.getByRole("textbox", { name: "Message" }).fill("Start session");
  await active.getByRole("button", { name: "Send", exact: true }).click();
  await expect(active.getByRole("article", { name: "You" })).toHaveText("Start session");
  expect(daemon.calls.find(call => call.method === "session.create")?.params).toMatchObject({
    cwd: directory, loginId: "claude", model: "sonnet",
    options: { effort: "high", speed: "fast", permissions: "auto", agentMode: "plan", ultracode: true },
  });
  await active.getByRole("button", { name: "Ultracode", pressed: true }).click();
  await expect(active.getByRole("button", { name: "Ultracode", pressed: false })).toBeVisible();

  const tabs = page.getByRole("button", { name: "New tab in Agent pane" });
  await tabs.first().click();
  await expect(active.getByRole("button", { name: "Ultracode", pressed: true })).toBeVisible();
  await tabs.last().click();
  await expect(active.getByRole("button", { name: "Ultracode", pressed: false })).toBeVisible();
  await expect(active.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await expect(active.getByRole("article", { name: "You" })).toHaveCount(0);
  await page.getByRole("button", { name: "New workspace", exact: true }).click();
  await expect(active.getByRole("button", { name: "Ultracode", pressed: true })).toBeVisible();
  await expect(active.getByRole("button", { name: "Model: Sonnet High" })).toBeVisible();
  await expect(active.getByRole("button", { name: "Speed: Fast" })).toBeVisible();
  await expect(active.getByRole("button", { name: "Folder: checkout" })).toBeEnabled();
  await active.getByRole("button", { name: "Plan mode", pressed: true }).click();
  await expect(active.getByRole("button", { name: "Permissions: Auto-review" })).toBeEnabled();
  expect(daemon.calls.filter(call => call.method === "session.create")).toHaveLength(1);
});

test("opening a tab during restore inherits the incoming session snapshot", async ({ page }) => {
  const options: { sessionSnapshotReady?: Promise<void> } = {};
  await agentDaemon(page, options);
  await page.goto("/");
  await selectProvider(page, "Codex", "High");
  await composer(page).fill("Original conversation");
  await composer(page).press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("button", { name: "Plan mode", pressed: false }).click();
  await expect(page.getByRole("button", { name: "Plan mode", pressed: true })).toBeVisible();
  const snapshot = Promise.withResolvers<void>();
  options.sessionSnapshotReady = snapshot.promise;
  try {
    await page.reload();
    await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  } finally { snapshot.resolve(); }
  await expect(page.getByRole("tab", { name: "Agent", exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Folder: ~" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Plan mode", pressed: true })).toBeVisible();
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
});

test("the new tab shortcut opens a fresh Agent in the focused pane", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Left draft");
  await page.keyboard.press("ControlOrMeta+d");
  const active = page.locator('.agent-window[data-active="true"] textarea');
  await active.fill("Right draft");
  const right = page.locator(".dv-active-group");
  const before = await right.boundingBox();
  await page.keyboard.press("ControlOrMeta+t");
  await expect(right.getByRole("tab")).toHaveCount(2);
  await expect(page.getByRole("tablist")).toHaveCount(2);
  expect(await right.boundingBox()).toEqual(before);
  await expect(active).toHaveValue("");
  await page.keyboard.type("New draft");
  await expect(active).toHaveValue("New draft");
  await expect(active).toBeFocused();
  await page.keyboard.press("ControlOrMeta+w");
  await expect(active).toHaveValue("Right draft");
  await expect(composer(page).first()).toHaveValue("Left draft");
});

test("split shortcuts open fresh Agent panes relative to the focused pane", async ({ page }) => {
  await page.goto("/");
  await composer(page).fill("Draft in the original pane");
  const agents = page.getByRole("tab", { name: "Agent", exact: true });
  const active = page.locator(".dv-active-group");
  const original = await active.boundingBox();
  await page.keyboard.press("ControlOrMeta+d");
  await page.keyboard.type("right");
  await expect(agents).toHaveCount(2);
  const right = await active.boundingBox();
  expect(right!.x).toBeGreaterThan(original!.x);
  expect(right!.y).toBe(original!.y);
  await page.keyboard.press("ControlOrMeta+Shift+d");
  await page.keyboard.type("below");
  await expect(agents).toHaveCount(3);
  const below = await active.boundingBox();
  expect(Math.abs(below!.x - right!.x)).toBeLessThanOrEqual(1);
  expect(below!.y).toBeGreaterThan(right!.y);
  await expect(composer(page)).toHaveCount(3);
  await expect(page.locator('.agent-window[data-active="true"] textarea')).toBeFocused();
  expect(await composer(page).evaluateAll(fields => fields.map(field => (field as HTMLTextAreaElement).value).sort()))
    .toEqual(["Draft in the original pane", "below", "right"]);
});

test("an open composer popup fits its pane as a split workspace resizes", async ({ page }) => {
  await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).focus();
  await page.keyboard.press("ControlOrMeta+d");
  await expect(composer(page)).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Shift+d");
  await expect(composer(page)).toHaveCount(3);
  const trigger = page.locator('.agent-window[data-active="true"]').getByRole("button", { name: "Connections" });
  await trigger.click();
  const popup = page.getByRole("dialog", { name: "Connections" });
  await expect(popup).toContainText("Direct MCP");
  const pane = page.locator(".dv-groupview.dv-active-group");
  for (const viewport of [{ width: 1000, height: 290 }, { width: 1100, height: 760 }]) {
    await page.setViewportSize(viewport);
    await expect.poll(async () => (await pane.boundingBox())!.height).toBeLessThan(viewport.height / 2);
    await expect.poll(async () => {
      const bounds = await pane.boundingBox();
      const menu = await popup.boundingBox();
      return !!bounds && !!menu && menu.x >= bounds.x && menu.y >= bounds.y &&
        menu.x + menu.width <= bounds.x + bounds.width + 1 && menu.y + menu.height <= bounds.y + bounds.height + 1;
    }).toBe(true);
    if (viewport.height === 290) {
      expect(await popup.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    }
  }
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.setViewportSize({ width: 600, height: 420 });
  await expect(trigger).toBeHidden();
  await expect(popup).toHaveCount(0);
});

for (const platform of ["MacIntel", "Win32"]) {
  test(`workspace navigation from the composer preserves drafts and wraps on ${platform}`, async ({ page }) => {
    await page.addInitScript(platform => Object.defineProperty(navigator, "platform", { value: platform }), platform);
    await page.goto("/");
    const primary = platform === "MacIntel" ? "Meta" : "Control";
    const field = page.locator('.agent-window[data-active="true"] textarea[aria-label="Message"]');
    await field.fill("original");
    await page.getByRole("button", { name: "New tab in Agent pane" }).click();
    await field.fill("second tab");
    if (platform === "Win32") {
      const allowed = await field.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true, cancelable: true, key: "[", code: "BracketLeft", ctrlKey: true, altKey: true, modifierAltGraph: true,
      })));
      expect(allowed).toBe(true);
      await expect(field).toBeFocused();
    }
    await field.press(`${primary}+Alt+BracketRight`);
    await expect(field).toHaveValue("original");
    await field.press(`${primary}+Alt+BracketLeft`);
    await expect(field).toHaveValue("second tab");
    await field.press(`${primary}+d`);
    await field.fill("right pane");
    await field.press(`${primary}+Alt+ArrowRight`);
    await expect(field).toBeFocused();
    await field.press(`${primary}+Alt+ArrowLeft`);
    await expect(field).toHaveValue("second tab");
    await field.press(`${primary}+BracketLeft`);
    await expect(page.locator("header h1")).toHaveText("Scratch");
    await field.press(`${primary}+BracketRight`);
    await expect(page.locator("header h1")).toHaveText("unimux");
    await expect(field).toHaveValue("second tab");
    await field.press(`${primary}+2`);
    await expect(page.locator("header h1")).toHaveText("Experiments");
    await field.press(`${primary}+9`);
    await expect(page.locator("header h1")).toHaveText("Experiments");
    await field.press(`${primary}+1`);
    await expect(field).toHaveValue("second tab");
  });
}

test("title-bar usage follows window visibility independently of the sidebar", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const weekly = page.getByRole("banner").getByRole("progressbar", { name: "Claude Code Weekly usage" });
  await expect(weekly).toHaveAttribute("value", "28");
  const session = page.getByRole("banner").getByRole("progressbar", { name: "Claude Code Session usage" });
  await daemon.usage("claude", [{ ...sessionQuota, used: 79 }, { ...weeklyQuota, used: 80 }]);
  await expect(session).toHaveAttribute("value", "79");
  await expect(session).not.toHaveAttribute("data-warning");
  await expect(weekly).toHaveAttribute("data-warning", "true");
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  const watches = () => daemon.calls.filter(c => c.method === "login.usage.watch" && c.params.loginId === "claude");
  await expect(weekly).toHaveAttribute("value", "80");
  expect(watches()).toHaveLength(1);
  async function setHidden(hidden: boolean) {
    await page.evaluate(hidden => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  }
  await setHidden(true);
  await expect.poll(() => watches().at(-1)?.params.enabled).toBe(false);
  await setHidden(false);
  await expect(weekly).toHaveAttribute("value", "28");
  await expect(weekly).not.toHaveAttribute("data-warning");
  expect(watches().at(-1)?.params.enabled).toBe(true);
});

test("usage shows the email below the login name beside a centered icon", async ({ page }) => {
  await agentDaemon(page, { customProvider: true });
  await page.goto("/");
  await page.getByRole("button", { name: "Studio usage" }).hover();
  const panel = page.getByRole("group", { name: "Studio usage" });
  await expect(panel).toBeVisible();
  const icon = (await panel.locator(".provider-icon").boundingBox())!;
  const title = (await panel.getByText("Studio", { exact: true }).boundingBox())!;
  const email = (await panel.getByText("studio@example.test").boundingBox())!;
  expect(icon.x + icon.width).toBeLessThan(title.x);
  expect(email.x).toBe(title.x);
  expect(email.y).toBeGreaterThanOrEqual(title.y + title.height);
  expect(icon.y + icon.height / 2).toBeCloseTo((title.y + email.y + email.height) / 2, 1);
  await page.getByRole("button", { name: "Claude Code usage" }).hover();
  const compact = page.getByRole("group", { name: "Claude Code usage" });
  await expect(compact).toBeVisible();
  expect((await compact.locator(".provider-icon").boundingBox())!.height).toBeLessThan(icon.height);
});

test("logins sharing both name and email stay distinct in Settings, usage and model selection", async ({ page }) => {
  await agentDaemon(page, { customProvider: true });
  await page.goto("/");
  const settings = await providerSettings(page);
  await settings.getByRole("button", { name: "Manage Studio logins" }).click();
  await settings.getByRole("button", { name: "Add login" }).click();
  await settings.getByRole("textbox", { name: "Login name" }).press("Escape");
  const names = ["Studio · Default", "Studio · managed-"];
  for (const name of names) await expect(settings.getByRole("checkbox", { name: "Enable " + name })).toBeChecked();
  await settings.close();
  await page.getByRole("button", { name: names[0] + " usage" }).hover();
  await expect(page.locator(".usage-identity strong")).toHaveText(names[0]!);
  await expect(page.locator(".usage-identity span")).toHaveText("studio@example.test");
  await page.getByRole("button", { name: /^Model:/ }).click();
  await expect(page.locator(".choice-group")).toContainText(["Claude Code", "Codex", ...names]);
});

test("a new provider supplies its own usage periods and compact meter labels", async ({ page }) => {
  const daemon = await agentDaemon(page, { customProvider: true });
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Studio usage" });
  await expect(trigger.getByRole("progressbar").first()).toBeVisible();
  await daemon.usage("studio", [
    { id: "day", label: "Daily renders", shortLabel: "day", order: 0, used: 30 },
    { id: "cycle", label: "Billing cycle", shortLabel: "mo", order: 1, used: 11 },
    { id: "burst", label: "Burst capacity", shortLabel: "5m", order: 2, used: 47 },
  ], { resets: [
    { id: "render", label: "Render pass", description: "Restores 20 renders for this project.", count: 1 },
    { id: "queue", label: "Queue boost", description: "Opens another render queue.", count: 3,
      blockedReason: "Wait for your current render to finish" },
  ] });
  await expect(trigger.locator(".provider-quota span:last-child")).toHaveText(["day", "mo"]);
  await trigger.hover();
  const panel = page.getByRole("group", { name: "Studio usage" });
  await expect(panel.getByRole("progressbar")).toHaveCount(3);
  await expect(panel.getByRole("progressbar", { name: "Studio Burst capacity used" })).toHaveAttribute("value", "47");
  const boost = panel.getByRole("group", { name: "Queue boost" });
  await expect(boost).toContainText("Wait for your current render to finish");
  await expect(boost.getByRole("button")).toHaveCount(0);
  const pass = panel.getByRole("group", { name: "Render pass" });
  await expect(pass).toContainText("Restores 20 renders for this project.");
  await pass.getByRole("button", { name: "Use reset" }).click();
  await pass.getByRole("button", { name: "Confirm" }).click();
  await expect(panel).toContainText("Reset applied.");
  expect(daemon.calls.find(c => c.method === "login.usage.reset")?.params).toEqual({ loginId: "studio", offer: "render" });
});

test("title-bar logins stay aligned across loading, usage, unavailable and sign-in", async ({ page }) => {
  const details = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { usageReady: details.promise, singleQuota: true });
  await page.goto("/");
  const row = page.getByRole("region", { name: "Claude Code", exact: true });
  await expect(row.getByText("Loading…")).toBeVisible();
  const layout = () => page.locator(".login-meters .provider-summary").evaluateAll(rows =>
    rows.map(row => {
      const {x, width, height} = row.getBoundingClientRect();
      return {x, width, height, iconX: row.querySelector(".provider-icon")!.getBoundingClientRect().x};
    }));
  const initial = await layout();
  expect(initial).toHaveLength(2);
  details.resolve();
  await expect(row.getByRole("progressbar", { name: "Claude Code Weekly usage" })).toBeVisible();
  expect(await layout()).toEqual(initial);
  await daemon.usage("claude", [], {issue: "unavailable"});
  await expect(row).toContainText("Usage unavailable");
  expect(await layout()).toEqual(initial);

  daemon.setAuth({ status: "signed_out" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const signIn = row.getByRole("button", { name: "Sign in to Claude Code" });
  await expect(signIn).toBeVisible();
  expect(await layout()).toEqual(initial);
  await signIn.click();
  await expect(page.getByRole("dialog", { name: "Sign in to Claude Code" })).toBeVisible();
  expect(await layout()).toEqual(initial);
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
  await page.setViewportSize({ width: 650, height: 500 });
  const header = page.getByRole("banner");
  const [bar, left, right, gear] = await Promise.all([header.boundingBox(), claude.boundingBox(),
    header.getByRole("region", { name: "Codex", exact: true }).boundingBox(),
    header.getByRole("button", { name: "Settings", exact: true }).boundingBox()]);
  expect([24, 32]).toContain(bar!.height);
  expect(left!.x + left!.width).toBeLessThan(right!.x);
  expect(right!.x + right!.width).toBeLessThan(gear!.x);
  expect(gear!.x + gear!.width).toBeLessThanOrEqual(650);

  const trigger = page.getByRole("button", { name: "Model: Sonnet Low" });
  await expect(trigger.locator(".provider-icon")).toHaveCSS("mask-image", await icon.evaluate(e => getComputedStyle(e).maskImage));
  await trigger.click();
  await page.keyboard.type("Codex mini");
  await page.getByRole("menuitemradio", { name: "Codex mini" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Low" })).toBeFocused();
  await page.getByRole("button", { name: "Back to models" }).click();
  await expect(page.getByRole("menuitemradio", { name: "Sonnet" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Codex model" }).click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await selectProvider(page, "Codex", "High");
  const pickerIcon = page.getByRole("button", { name: "Model: Codex model High" }).locator(".provider-icon");
  const headerIcon = page.getByRole("region", { name: "Codex", exact: true }).locator(".provider-icon");
  await expect(pickerIcon).toHaveAttribute("data-provider", "codex");
  await expect(pickerIcon).toHaveCSS("mask-image", await headerIcon.evaluate(e => getComputedStyle(e).maskImage));
});

test("draft launch settings override last use, and provider selection syncs across windows", async ({ page, context }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.evaluate(() => localStorage.setItem("unimux.lastAgentConfiguration", JSON.stringify({
    loginId: "claude", model: "sonnet", cwd: "/other", options: { effort: "high" } })));
  await page.reload();
  await expect(page.getByRole("button", { name: "Model: Codex model Low" })).toBeVisible();
  const other = await context.newPage();
  await other.goto("/");
  const settings = await providerSettings(page);
  await settings.getByRole("checkbox", { name: "Claude Code" }).click();
  await expect(settings.getByRole("checkbox", { name: "Claude Code" })).not.toBeChecked();
  await expect(other.getByRole("progressbar", { name: "Claude Code Weekly usage" })).toHaveCount(0);
  await expect(page.getByRole("progressbar", { name: "Claude Code Weekly usage" })).toHaveCount(0);
  await settings.close();
  expect(daemon.calls.some(c => c.method === "session.create")).toBe(false);
  await other.close();
});

test("Agent is the only initial tab and the default for new tabs", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("tab")).toHaveText(["Agent"]);
  await expect(composer(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Start session", exact: true })).toHaveCount(0);
  await expect(page.getByText("Open the unimux desktop app to connect to the daemon.")).toBeVisible();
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

test("the active agent pane edits the end of its draft and sends without taking reading focus", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const left = page.locator(".agent-window").first();
  const right = page.locator(".agent-window").last();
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
  await input.evaluate(field => (field as HTMLTextAreaElement).setSelectionRange(0, 0));
  await transcript.click();
  await expect(transcript).toBeFocused();
  await transcript.evaluate(element => {
    const data = new DataTransfer();
    data.setData("text/plain", " pasted\ntext");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: data });
    element.dispatchEvent(paste);
  });
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Hello pasted\ntext");
  await page.getByRole("tab", { name: "Agent" }).last().click();
  await page.keyboard.type("/");
  await expect(right.getByRole("textbox", { name: "Message" })).toHaveValue("/");
  await expect(input).toHaveValue("Hello pasted\ntext");
  await page.getByRole("tab", { name: "Agent" }).first().click();
  await page.keyboard.press("Backspace");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Hello pasted\ntex");
  await input.evaluate(field => (field as HTMLTextAreaElement).setSelectionRange(0, 0));
  await transcript.click();
  await page.keyboard.press("Delete");
  await expect(input).toHaveValue("Hello pasted\ntex");
  await page.keyboard.type("t");
  await expect(input).toHaveValue("Hello pasted\ntext");
  await transcript.click();
  await expect(transcript).toBeFocused();
  await page.keyboard.press("Shift+Enter");
  expect(daemon.calls.some(call => call.method === "session.send")).toBe(false);
  await page.keyboard.press("Enter");
  await expect(left.getByRole("article", { name: "You" })).toHaveText("Hello pasted\ntext");
  expect(daemon.calls.filter(call => call.method === "session.send")).toHaveLength(1);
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
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "completed", startedAt: startAt });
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

  await page.keyboard.press("ControlOrMeta+Alt+ArrowRight");
  await expect.poll(selected).toBe("");
  await page.keyboard.press("ControlOrMeta+Alt+ArrowLeft");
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

test("a draft over 2 MiB survives desktop save and restore before the first send", async ({ page }) => {
  const daemon = await agentDaemon(page, { desktop: true });
  // Keep text layout out of this persistence check, including after reload.
  await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "textarea { display: none !important }";
    document.head.append(style);
  }));
  await page.goto("/");
  const draft = "  First line\n" + "éclair ".repeat(270_000);
  const message = page.locator('textarea[aria-label="Message"]');
  await message.evaluate((el, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, draft);
  await expect.poll(() => Object.values(daemon.boards.get("unimux")?.windows ?? {}).some(tab =>
    typeof tab.state === "object" && tab.state !== null && "draft" in tab.state && tab.state.draft === draft)).toBe(true);
  await selectProvider(page, "Codex");
  await expect.poll(() => Object.values(daemon.boards.get("unimux")!.windows).some(tab =>
    typeof tab.state === "object" && tab.state !== null && "loginId" in tab.state && tab.state.loginId === "codex")).toBe(true);
  await page.reload();
  expect(await message.evaluate((el, expected) => (el as HTMLTextAreaElement).value === expected, draft)).toBe(true);
  await expect(page.getByRole("button", { name: "Model: Codex model Low" })).toBeVisible();
  expect(daemon.calls.some(c => c.method === "session.create")).toBe(false);
});

test("sends checkpoint one copy of the prompt and preserve an empty edit", async ({ page }) => {
  const receipt = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { desktop: true, sendReceipt: receipt.promise });
  await page.goto("/");
  const text = "original pending prompt";
  try {
    await composer(page).fill(text);
    await sendButton(page).click();
    await expect.poll(() => daemon.calls.filter(c => c.method === "session.send").length).toBe(1);
    const board = daemon.boards.get("unimux")!;
    const state = Object.values(board.windows)[0]!.state;
    expect(state).toMatchObject({pending: {text}});
    expect(state).not.toHaveProperty("draft");
    await composer(page).fill("");
  } finally { receipt.resolve(); }
  await expect.poll(() => Object.values(daemon.boards.get("unimux")!.windows)[0]!.state).toMatchObject({mode: "session", draft: ""});
  await expect.poll(() => Object.values(daemon.boards.get("unimux")!.windows)[0]!.state).not.toHaveProperty("pending");
  await page.reload();
  await expect(composer(page)).toHaveValue("");
});

test("retry sends the complete text of a deferred failed prompt", async ({page}) => {
  const text = "the complete prompt ".repeat(1000);
  const daemon = await agentDaemon(page, {itemFields: {text}});
  await page.goto("/");
  await composer(page).fill("start");
  await sendButton(page).click();
  await expect(composer(page)).toHaveValue("");
  await daemon.emit({type:"conversation.item", item:{type:"message.user",id:"user:long",sessionId:"session",
    turnId:"turn-1",at:startAt,sequence:5,revision:5,deferred:true,text:text.slice(0,2048)}});
  await daemon.emit({type:"session.status",status:"idle",outcome:"failed",turnId:"turn-1",errorCode:"rate_limit",error:"Usage limit reached"});
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await expect.poll(()=>daemon.calls.filter(c=>c.method==="session.send").length).toBe(2);
  expect(daemon.calls.filter(c=>c.method==="session.send")[1]!.params.text === text).toBe(true);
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

test("clicking the model button again closes the picker and keeps focus on the trigger", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const trigger = page.getByRole("button", { name: /^Model:/ });
  await trigger.click();
  await expect(page.locator(".choice-picker .popup-action").first()).toBeFocused();
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  await expect(page.locator(".choice-picker")).toHaveCount(0);
});

async function selectCheckout(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Choose folder" });
  const folder = page.getByRole("button", { name: "Folder: ~" });
  await expect(dialog).toHaveClass(/choice-picker/);
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByText(homeDirectory)).toBeVisible();
  await expect(dialog.getByRole("menuitem", { name: "Select folder" })).toBeFocused();
  await dialog.getByRole("menuitem", { name: "..", exact: true }).click();
  await expect(dialog.getByText("C:/Users", { exact: true })).toBeVisible();
  await dialog.getByRole("menuitem", { name: "..", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "checkout" }).click();
  await expect(dialog.getByText(directory)).toBeVisible();
  await expect(dialog.getByRole("menuitem", { name: "Select folder" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
}

test("a slow first folder listing, navigation and search keep one anchored popup", async ({ page }) => {
  const first = Promise.withResolvers<void>();
  const homeFolders = Array.from({ length: 150 }, (_, i) => "folder " + i);
  await agentDaemon(page, { directoryReady: first.promise, homeFolders });
  await page.setViewportSize({ width: 470, height: 360 });
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Folder: ~" });
  const popup = page.getByRole("dialog", { name: "Choose folder" });
  await trigger.click();
  await expect(popup.getByRole("status")).toHaveText("Loading folders…");
  const original = await popup.elementHandle();
  const box = await popup.boundingBox();
  const parent = popup.getByRole("menuitem", { name: "..", exact: true });
  first.resolve();
  await expect(popup.getByRole("menuitem", { name: "Select folder" })).toBeFocused();
  expect(await popup.boundingBox()).toEqual(box);
  await page.keyboard.press("End");
  await expect(popup.getByRole("menuitem", { name: "folder 149" })).toBeFocused();
  await page.keyboard.press("Home");
  await parent.click();
  await expect(popup.getByRole("menuitem", { name: "denied" })).toBeVisible();
  expect(await popup.boundingBox()).toEqual(box);
  await page.keyboard.type("den");
  await expect(popup.getByRole("menuitem")).toHaveCount(1);
  expect(await popup.boundingBox()).toEqual(box);
  expect(await popup.evaluate((node, first) => node === first, original)).toBe(true);
});

test("folder browsing opens with rows, ignores dismissed loads and signals a slow host", async ({ page }) => {
  const first = Promise.withResolvers<void>();
  const options = { directoryReady: first.promise };
  const daemon = await agentDaemon(page, options);
  await page.clock.install();
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Folder: ~" });
  const popup = page.getByRole("dialog", { name: "Choose folder" });
  await expect(trigger).toBeEnabled();
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  await trigger.click();
  await expect.poll(daemon.folderPicks).toBe(1);
  await page.clock.runFor(48);
  await expect(popup).toHaveCSS("opacity", "0");
  await expect(popup).toHaveCSS("pointer-events", "none");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  first.resolve();
  await page.clock.runFor(500);
  await expect(popup).toHaveCount(0);

  const second = Promise.withResolvers<void>();
  options.directoryReady = second.promise;
  await trigger.click();
  await expect.poll(daemon.folderPicks).toBe(2);
  await page.clock.runFor(64);
  await expect(popup).toHaveCSS("opacity", "0");
  second.resolve();
  const select = popup.getByRole("menuitem", { name: "Select folder" });
  await expect(select).toBeFocused();
  await expect(popup).toHaveCSS("opacity", "1");
  const next = Promise.withResolvers<void>();
  options.directoryReady = next.promise;
  await popup.getByRole("menuitem", { name: "..", exact: true }).click();
  await expect.poll(daemon.folderPicks).toBe(3);
  await page.clock.runFor(64);
  await expect(select).toBeVisible();
  await expect(popup.getByRole("status")).toHaveCount(0);
  await page.clock.runFor(500);
  await expect(popup.getByRole("status")).toHaveText("Loading folders…");
  next.resolve();
  await expect(popup.getByText("C:/Users", { exact: true })).toBeVisible();
  await expect(select).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  for (const dismiss of [() => page.keyboard.press("Tab"), () => composer(page).click()]) {
    const delayed = Promise.withResolvers<void>();
    options.directoryReady = delayed.promise;
    const count = daemon.folderPicks();
    await trigger.click();
    await expect.poll(daemon.folderPicks).toBe(count + 1);
    await dismiss();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    delayed.resolve();
    await page.clock.runFor(500);
    await expect(popup).toHaveCount(0);
  }
  await page.clock.resume();
});

test("the folder button opens a picker above its icon and /folder opens it above the composer", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const folder = page.getByRole("button", { name: "Folder: ~" });
  const picker = page.getByRole("dialog", { name: "Choose folder" });
  await expect(folder).toHaveAttribute("aria-haspopup", "dialog");
  for (const mode of ["button", "command"]) {
    if (mode === "button") await folder.click();
    else {
      await composer(page).fill("/folder");
      await composer(page).press("Enter");
    }
    await expect(picker).toHaveClass(/popup-menu.*choice-picker/);
    await expect(picker.getByRole("menuitem", { name: "..", exact: true })).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(picker.getByRole("textbox")).toBeHidden();
    const trigger = mode === "button" ? folder : composer(page);
    await expect.poll(async () => {
      const target = (await trigger.boundingBox())!;
      const box = (await picker.boundingBox())!;
      const aligned = mode === "command" ? Math.abs(box.x - target.x) < 2 :
        box.x <= target.x + 1 && box.x + box.width >= target.x + target.width - 1;
      return aligned && Math.abs(target.y - (box.y + box.height) - 4) < 2;
    }).toBe(true);
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({ path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/folder-" + mode + ".png" });
    if (mode === "button") await folder.click();
    else await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(folder).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toBeFocused();
  }
  await folder.click();
  await expect(picker).toBeVisible();
  await composer(page).click();
  await expect(picker).toHaveCount(0);
});

test("folder arrows browse from the focused row and Enter selects without opening the folder", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.getByRole("button", { name: "Folder: ~" }).click();
  const picker = page.getByRole("dialog", { name: "Choose folder" });
  const select = picker.getByRole("menuitem", { name: "Select folder" });
  await expect(select).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(picker.getByText("C:/Users", { exact: true })).toBeVisible();
  await expect(select).toBeFocused();
  await page.keyboard.press("End");
  await expect(picker.getByRole("menuitem", { name: "denied" })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(picker.getByText("C:/", { exact: true })).toBeVisible();
  await expect(select).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect(picker.getByRole("menuitem", { name: "..", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  await expect(picker.getByRole("menuitem", { name: "checkout" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(picker.getByText(directory)).toBeVisible();
  await expect(select).toBeFocused();
  await picker.getByRole("button", { name: "Home" }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(picker.getByText("C:/", { exact: true })).toBeVisible();
  await expect(select).toBeFocused();
  await page.keyboard.press("End");
  await expect(picker.getByRole("menuitem", { name: "Users" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Folder: Users" })).toBeVisible();
  await expect(composer(page)).toBeFocused();
  expect(daemon.folderPicks()).toBe(5);
});

test("folder search keeps horizontal arrows for the caret and Enter selects the match", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await composer(page).fill("/folder");
  await composer(page).press("Enter");
  const picker = page.getByRole("dialog", { name: "Choose folder" });
  const up = picker.getByRole("menuitem", { name: "..", exact: true });
  await up.click();
  await expect(picker.getByRole("menuitem", { name: "denied" })).toBeVisible();
  await page.keyboard.type("d");
  await page.keyboard.press("Backspace");
  await expect(picker.getByRole("menuitem", { name: "Select folder" })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(picker.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  await page.keyboard.type("chec");
  const search = picker.getByRole("textbox");
  await expect(search).toBeFocused();
  await expect(picker.getByRole("menuitem")).toHaveText("checkout");
  await page.keyboard.press("ArrowLeft");
  await expect(search).toHaveJSProperty("selectionStart", 3);
  await page.keyboard.press("ArrowRight");
  await expect(search).toHaveJSProperty("selectionStart", 4);
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Folder: checkout" })).toBeVisible();
  await expect(composer(page)).toBeFocused();
  expect(daemon.folderPicks()).toBe(3);
});

test("folder navigation lists Windows drives without offering the drive list as a working folder", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.getByRole("button", { name: "Folder: ~" }).click();
  const picker = page.getByRole("dialog", { name: "Choose folder" });
  for (const location of ["C:/Users", "C:/", "Drives"]) {
    await picker.getByRole("menuitem", { name: "..", exact: true }).click();
    await expect(picker.getByText(location, { exact: true })).toBeVisible();
  }
  await expect(picker.getByRole("menuitem", { name: "Select folder" })).toHaveCount(0);
  await expect(picker.getByRole("menuitem", { name: "C:/" })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await expect(picker.getByRole("menuitem", { name: "checkout" })).toBeVisible();
  await picker.getByRole("button", { name: "Home" }).click();
  await expect(picker.getByText(homeDirectory)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
});

test("folder navigation can recover from an inaccessible directory and cancel", async ({page}) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const folder = page.getByRole("button", { name: "Folder: ~" });
  await folder.click();
  const dialog = page.getByRole("dialog", { name: "Choose folder" });
  await dialog.getByRole("menuitem", { name: "..", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "denied" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Access denied");
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.getByText("C:/Users", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("menuitem", { name: "Select folder" })).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Home" }).click();
  await expect(dialog.getByText(homeDirectory)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(folder).toBeFocused();
});

test("the composer folder selector shows the selected project and stays fixed after sending", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page, "Codex");
  const folder = page.getByRole("button", { name: "Folder: ~", exact: true });
  await expect(folder).toBeEnabled();
  await expect(folder).toHaveText("~");
  await folder.click();
  await expect(page.getByRole("menuitem", { name: "..", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(folder).toBeFocused();
  await expect(folder).toBeEnabled();
  await expect(folder).toHaveText("~");
  await folder.click();
  await selectCheckout(page);
  const selected = page.getByRole("button", { name: "Folder: checkout" });
  await expect(selected).toHaveText("checkout");
  await expect(selected).not.toHaveAttribute("title");
  const tools = page.locator(".agent-composer-tools");
  await expect(tools.locator(".agent-folder + .agent-context-meter + .agent-send-button")).toBeVisible();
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
  expect(daemon.folderPicks()).toBe(5);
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
  const input = await message.elementHandle();
  await message.press("Enter");
  await expect(page.getByRole("article", { name: "You" })).toHaveText("First prompt");
  await expect(message).toHaveValue("");
  expect(await message.evaluate((element, original) => element === original, input)).toBe(true);
  expect(daemon.calls.filter(({ method }) => method.startsWith("session.") && method !== "session.telemetry.watch").map(({ method }) => method))
    .toEqual(["session.create", "session.subscribe", "session.send"]);
  expect(daemon.calls.find(({ method }) => method === "session.create")?.params).toMatchObject({ loginId: "codex", cwd: homeDirectory, model: "codex-test", options: { effort: "low" } });
  expect(daemon.folderPicks()).toBe(0);
  await expect(page.getByRole("button", { name: "Folder: ~" })).toBeDisabled();
  await page.reload();
  await expect(message).toHaveValue("");
});

test("working dots in different workspaces and the title bar pulse together", async ({ page }) => {
  await agentDaemon(page);
  await page.emulateMedia({ reducedMotion:"no-preference" });
  await page.goto("/");
  const start = async () => {
    await composer(page).fill("Start work");
    await sendButton(page).click();
    await expect(page.locator("header .workspace-working")).toHaveText("1");
  };
  await start();
  await page.getByRole("button", { name:"Experiments", exact:true }).click();
  await start();
  const dots = page.locator(".workspace-working");
  await expect(dots).toHaveCount(3);
  const sample = () => dots.evaluateAll(async elements => {
    const colors: string[][] = [];
    for (let i = 0; i < 16; i++) {
      await new Promise(requestAnimationFrame);
      colors.push(elements.map(dot => getComputedStyle(dot, "::before").backgroundColor));
    }
    return colors;
  });
  for (const toggle of [false, true]) {
    if (toggle) {
      await page.getByRole("button", {name:"Hide sidebar"}).click();
      await expect(page.locator(".workspace-working:visible")).toHaveCount(1);
      await page.getByRole("button", {name:"Show sidebar"}).click();
    }
    const samples = await sample();
    expect(new Set(samples.flat()).size).toBeGreaterThan(1);
    // WebKit can report synchronized start times 1 ms apart.
    const starts = await dots.evaluateAll(elements => elements.map(dot =>
      dot.getAnimations({subtree:true}).find(a => a instanceof CSSAnimation && a.animationName === "working-pulse")?.startTime)
      .filter(start => typeof start === "number"));
    expect(starts).toHaveLength(3);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThanOrEqual(1);
    // WebKit can round interpolated colors one channel step apart within a frame.
    for (const frame of samples) {
      const colors = frame.map(color => color.match(/\d+/g)!.map(Number));
      for (const channel of [0, 1, 2]) {
        const values = colors.map(rgb => rgb[channel]!);
        expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
      }
    }
  }
  await page.emulateMedia({reducedMotion:"reduce"});
  await expect.poll(() => dots.evaluateAll(elements =>
    elements.map(dot => getComputedStyle(dot,"::before").animationName))).toEqual(["none","none","none"]);
});

test("working counts follow a running session between workspaces as tabs are retargeted", async ({ page }) => {
  await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Start work");
  await sendButton(page).click();
  const nav = page.getByRole("navigation", { name: "Workspaces" });
  const original = nav.getByRole("button", { name: "unimux", exact: true });
  const destination = nav.getByRole("button", { name: "Experiments", exact: true });
  await expect(original).toHaveAccessibleDescription("1 working agent");
  await destination.click();
  await composer(page).fill("/resume");
  await composer(page).press("Enter");
  await page.getByRole("dialog", { name: "Recent sessions" }).getByRole("menuitem", { name: /Claude Code · running/ }).click();
  await expect(destination).toHaveAccessibleDescription("1 working agent");
  await original.click();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await page.getByRole("button", { name: "Close Agent", exact: true }).first().click();
  await expect(original.locator(".workspace-working")).toBeHidden();
  await expect(destination).toHaveAccessibleDescription("1 working agent");
  await expect(page.locator("header .workspace-working")).toBeHidden();
  await destination.click();
  await expect(page.locator("header .workspace-working")).toBeVisible();
});

test("working indicators survive compaction, deferred work and a reconnect until the final report", async ({ page }) => {
  const options: { sessionSnapshotReady?: Promise<void> } = {};
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await composer(page).fill("Review");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("button", {name:"New tab in Agent pane"}).click();
  const dots = page.locator(".workspace-working");
  const notices = page.locator(".workspace-notices");
  const turnId = "turn-1";
  for (const status of ["running","completed"] as const) {
    await daemon.emit({type:"activity.updated", turnId, itemId:"compact", name:"Context", category:"compaction", status});
    await expect(dots).toHaveCount(2);
    await expect(notices).toHaveCount(0);
  }
  const work = { id:"review", title:"Review", kind:"subagent" as const, startedAt:startAt };
  await daemon.emit({type:"background.updated", turnId, work:{...work,status:"running"}, workState:"working"});
  await daemon.emit({type:"session.status", turnId, status:"idle", outcome:"completed", completionDeferred:true, workState:"working"});
  await daemon.emit({type:"background.updated", turnId, work:{...work,status:"completed",reportPending:true}, workState:"working"});
  await expect(dots).toHaveText(["1","1"]);
  const reconnect = Promise.withResolvers<void>();
  options.sessionSnapshotReady = reconnect.promise;
  try {
    await daemon.disconnect();
    await expect.poll(() => daemon.calls.filter(c => c.method === "session.subscribe").length).toBe(2);
    await expect(dots).toHaveText(["1","1"]);
  } finally { reconnect.resolve(); }
  await expect(page.getByRole("button", {name:/^Model:/}).last()).toBeEnabled();
  await daemon.emit({type:"session.status",turnId:"continuation",status:"running"});
  await expect(dots).toHaveText(["1","1"]);
  await expect(notices).toHaveCount(0);
  await daemon.emit({type:"session.status",turnId:"continuation",status:"idle",outcome:"completed"});
  await expect(dots).toHaveCount(0);
  await expect(notices).toHaveText(["1","1"]);
});

test("a newly opened desktop window receives live working counts from the workspace owner", async ({ page, context }) => {
  const daemon = await agentDaemon(page, { desktop: true, windowWorkspace: "unimux" });
  await page.goto("/");
  await composer(page).fill("Start work");
  await sendButton(page).click();
  await expect(page.locator("header .workspace-working")).toHaveText("1");

  const other = await context.newPage();
  const peer = await agentDaemon(other, { desktop: true, windowWorkspace: "experiments" });
  await other.goto("/");
  const row = other.getByRole("button", { name: "unimux", exact: true });
  await expect(row).toHaveAccessibleDescription(/1 working agent/);
  await expect(other.locator("header .workspace-working")).toBeHidden();
  await daemon.emit({ type: "session.status", status: "idle", turnId: "turn-1" });
  await expect(row.locator(".workspace-working")).toBeHidden();
  expect(peer.calls.some(call => call.method === "session.subscribe")).toBe(false);
});

test("two panes follow one session, resolve a shared approval, stop, and restore after reload", async ({ page }) => {
  const responseReady = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page,{responseReady:responseReady.promise});
  await page.goto("/");
  const working = page.locator("header .workspace-working");
  const nav = page.getByRole("navigation", { name: "Workspaces" });
  const newWorkspace = page.locator("header").getByRole("button", { name: "New workspace" });
  await expect(page.locator("header .workspace-indicators")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  const before = await newWorkspace.boundingBox();
  await composer(page).fill("Explain the layout.");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveText("Explain the layout.");
  await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Split right" }).click();
  const second = composer(page).nth(1);
  await second.fill("/resume");
  await second.press("Enter");
  await page.getByRole("dialog", { name: "Recent sessions" }).getByRole("menuitem", { name: /Claude Code · running/ }).click();
  await expect(composer(page)).toHaveCount(2);
  await expect(page.getByText("Explain the layout.", { exact: true })).toHaveCount(2);
  await expect(working).toHaveText("1");
  await expect(nav.locator(".workspace-working:visible")).toHaveText("1");
  await expect(page.locator('header button[aria-label="New workspace"] + .workspace-indicators')).toHaveText("1");
  expect(await newWorkspace.boundingBox()).toEqual(before);
  expect(daemon.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(1);

  await daemon.emit({ type: "message.delta", itemId: "answer", turnId: "turn-1", delta: "A shared " });
  await expect(page.getByText("A shared", { exact: true })).toHaveCount(2);
  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await daemon.emit({ type: "request.opened", request: {
    kind: "approval", id: "approval-1", turnId: "turn-1", title: "Read the project", detail: { kind: "tool", tool: "Read", input: JSON.stringify({ path: "app.ts" }) },
    choices: [{ id: "allow", label: "Approve once", effect: "allow" as const, scope: "once" as const }],
  } });
  await expect(working).toBeHidden();
  // The focused mirror already displays this request.
  await expect(page.locator("header .workspace-notices")).toBeHidden();
  expect(await newWorkspace.boundingBox()).toEqual(before);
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
  await expect(working).toBeVisible();
  await expect(page.getByRole("region", { name: "Approval request" })).toHaveCount(0);

  await daemon.emit({ type: "session.status", status: "waiting", turnId: "turn-1" });
  await daemon.emit({ type: "request.opened", request: {
    kind: "question", id: "question-1", turnId: "turn-1",
    questions: [{ id: "scope", prompt: "Which scope?", options: [{ id: "ui", label: "UI" }, { id: "all", label: "All" }] }],
  } });
  const question = page.getByRole("region", { name: "Agent questions" }).first();
  await question.getByRole("radio", { name: "UI" }).click();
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

test("successful completion marks only an unfocused pane unread and clicking it plays one cmux pulse", async ({ page }) => {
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
  await expect(ring).toHaveCSS("border-radius", "7px");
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
  await composer(page).last().press("x");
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
  ] satisfies import("@unimux/daemon-protocol").ApprovalChoice[];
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
  await expect(card.getByRole("button", { name: "Approve once" })).toHaveCSS("box-shadow", /inset/);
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
    await expect(page.locator('[data-attention="unread"]')).toBeVisible();
    await composer(page).click();
    await expect(page.locator('[data-attention="flash"]')).toBeVisible();
    await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
    expect(daemon.calls.filter(({ method }) => method === "session.subscribe")).toHaveLength(1);
    await page.reload();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    await expect(page.locator(".window-attention-ring")).toHaveCount(0);
  });
}

test("a hidden tab receives completion through reconnect and flashes on tab press", async ({ page }) => {
  const daemon = await agentDaemon(page, { history: { pageSize: 1, ready: Promise.resolve() } });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await composer(page).fill("Hidden work");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await page.getByRole("button", { name: "New tab in Agent pane" }).click();
  await expect(page.getByRole("article", { name: "You" })).toHaveCount(0);
  await daemon.disconnect();
  await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
  await daemon.emit({ type: "session.status", status: "running", turnId: "turn-2" });
  await daemon.emit({ type: "message.user", turnId: "turn-2", text: "Later update" });
  await expect.poll(() => daemon.calls.filter(({ method }) => method === "session.subscribe").length).toBe(2);
  await expect(page.locator(".window-attention-ring")).toHaveCount(0);
  const tab = page.getByRole("tab", { name: "Agent" }).first();
  await expect(tab).toHaveAccessibleDescription("1 unread notice");
  await tab.hover();
  await page.mouse.down();
  await expect(page.getByText("Later update", { exact: true })).toBeVisible();
  await expect(page.locator('[data-attention="flash"]')).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
});

for (const input of ["click", "typing", "Enter", "ArrowDown", "paste", "text insertion"]) {
  test(`completion in an inactive OS window stays unread until pane input via ${input}`, async ({ page }) => {
    const daemon = await agentDaemon(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await composer(page).fill("Work while away");
    await sendButton(page).click();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    if (input === "Enter") await composer(page).fill("Next prompt");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".agent-window")).toHaveAttribute("data-active", "false");
    await daemon.emit({ type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1" });
    await expect(page.locator('[data-attention="unread"]')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".agent-window")).toHaveAttribute("data-active", "true");
    if (input === "click") {
      await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: "Split right" })).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Escape");
    }
    await composer(page).focus();
    await page.keyboard.press("Shift");
    await expect(page.locator('[data-attention="unread"]')).toBeVisible();
    if (input === "click") await composer(page).click();
    else if (input === "typing") {
      await composer(page).blur();
      await page.keyboard.type("a");
      await expect(composer(page)).toHaveValue("a");
    } else if (input === "paste") await composer(page).dispatchEvent("paste");
    else if (input === "text insertion") await page.keyboard.insertText("字");
    else await page.keyboard.press(input);
    await expect(page.locator('[data-attention="unread"]')).toHaveCount(0);
    await expect(page.locator('[data-attention="flash"]')).toBeVisible();
    await expect(page.locator('[data-attention="flash"]')).toHaveCount(0);
    if (input === "Enter") expect(daemon.calls.filter(call => call.method === "session.send")).toHaveLength(2);
  });
}

test("live activity shows deterministic summaries, reasoning, plans, waiting and completed timing", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.clock.install();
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
  const spinner = status.locator(".agent-work-spinner");
  const arrow = status.locator(".agent-work-chevron");
  await expect(spinner).toBeVisible();
  await expect(arrow).toHaveCount(0);
  await daemon.emit({ type: "activity.updated", category: "reasoning", itemId: "thought", name: "Reasoning", status: "running", turnId: "turn-1" });
  await daemon.emit({ type: "activity.delta", itemId: "thought", channel: "detail", delta: "Inspecting the layout.", turnId: "turn-1" });
  await expect(status).toContainText("Thinking");
  const thinking = page.getByRole("button", { name: "Thinking", exact: true });
  await page.mouse.move(0, 0);
  await expect(spinner).toBeVisible();
  await expect(arrow).toBeVisible();
  const timer = (await status.locator(".agent-work-time").boundingBox())!;
  expect((await arrow.boundingBox())!.x).toBeGreaterThan(timer.x + timer.width);
  expect(await labelX()).toBe(initialX);
  await thinking.hover();
  await expect(spinner).toBeVisible();
  await expect(arrow).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await thinking.click();
  await page.mouse.move(0, 0);
  await expect(spinner).toBeVisible();
  await expect(arrow).toHaveCSS("rotate", "90deg");
  expect(await labelX()).toBe(initialX);
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
  await daemon.emit({ type: "activity.updated", category: "reasoning", itemId: "thought", name: "Reasoning", status: "completed", turnId: "turn-1", detail: "Inspecting the layout." });
  await daemon.emit({ type: "tool.updated", category: "read", itemId: "read", name: "Read", status: "completed", turnId: "turn-1", paths: ["app.ts"] });
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  const quick = { type: "tool.updated", category: "command", itemId: "quick", name: "Command", turnId: "turn-1" } as const;
  await daemon.emit({ ...quick, status: "running" });
  await page.clock.runFor(10);
  await expect(page.locator(".agent-work-title").filter({hasText:"Running command"})).toBeVisible();
  await expect(status.getByRole("button", {name:"Working", exact:true})).toBeVisible();
  await daemon.emit({ ...quick, status: "completed" });
  await page.clock.runFor(250);
  await expect(status.getByRole("button", {name:"Working", exact:true})).toBeVisible();
  await page.clock.resume();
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
  const responding = page.getByRole("button", { name: "Responding", exact: true });
  await expect(responding).toBeVisible();
  await expect(status.locator(".agent-work-time")).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await expect(arrow).toBeVisible();
  // One disclosure contains every work item, including the plan and reasoning.
  await expect(page.locator(".agent-work-summary > button")).toHaveCount(1);
  if (await responding.getAttribute("aria-expanded") === "false") await responding.click();
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
  await expect(page.getByText("Verify", { exact: true })).toBeVisible();
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "answer", phase: "final", startSequence: 18, startedAt: responseStart, text: "Verified." });
  await daemon.emit({ type: "session.status", status: "idle", turnId: "turn-1", outcome: "completed", startedAt },
    new Date(Date.parse(startedAt) + 65000).toISOString());
  await expect(status.locator(".agent-work-time")).toHaveCount(0);
  const work = page.getByRole("button", { name: "Worked for 1m 5s", exact: true });
  await expect(work).toBeVisible();
  await page.reload();
  await expect(work).toBeVisible();
  await expect(work).toHaveAttribute("aria-expanded", "false");
  await page.mouse.move(0, 0);
  const clock = status.locator(".lucide-clock");
  await expect(clock).toBeVisible();
  await expect(arrow).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await work.focus();
  await expect(arrow).toBeVisible();
  await expect(clock).toBeVisible();
  expect(await labelX()).toBe(initialX);
  await work.click();
  await expect(page.getByText("Inspecting the layout.", { exact: true })).toBeVisible();
});

test("a restored Agent tab paints its editable draft on the first frame", async ({page}) => {
  await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Saved draft");
  await page.getByRole("button", {name: "New tab in Agent pane"}).click();
  await composer(page).fill("Other tab");
  await page.reload();
  await expect(composer(page)).toHaveValue("Other tab");
  const tab = page.getByRole("tab", {name: "Agent"}).first();
  const frame = await tab.evaluateHandle(node => ({
    draft: new Promise(resolve => node.addEventListener("pointerdown", () => requestAnimationFrame(function sample() {
      if (node.getAttribute("aria-selected") !== "true") {
        requestAnimationFrame(sample);
        return;
      }
      const pane = node.closest(".dv-groupview")!.querySelector(".dv-content-container")!.getBoundingClientRect();
      const host = document.elementFromPoint(pane.x + pane.width / 2, pane.y + pane.height / 2)?.closest(".window-host");
      const field = host?.querySelector("textarea");
      if (!field || field.disabled) return resolve(null);
      const rect = field.getBoundingClientRect();
      resolve(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === field ? field.value : null);
    }), {once: true, capture: true})),
  }));
  await tab.click();
  expect(await frame.evaluate(result => result.draft)).toBe("Saved draft");
});

test("switching agent tabs restores the reading row or follows new messages at the bottom", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({width: 800, height: 550});
  await page.goto("/");
  await composer(page).fill("Start a conversation");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toBeVisible();
  const list = page.getByRole("region", {name: "Conversation"});
  for (let i = 1; i <= 40; i++) {
    await daemon.emit({type: "message.user", turnId: `turn-text-${i}`, text: `Message ${i}. ` + "Text that can wrap. ".repeat(10)});
  }
  await expect(list.locator('[data-chat-row="user:turn-text-40"]')).toBeInViewport();

  await page.getByRole("button", {name: "New tab in Agent pane"}).click();
  const tabs = page.getByRole("tab", {name: "Agent"});
  for (let i = 1; i <= 12; i++) {
    await daemon.emit({type: "message.user", turnId: `away-${i}`, text: `Arrived while hidden ${i}`});
  }
  await tabs.first().click();
  await expect(list.getByText("Arrived while hidden 12", {exact: true})).toBeInViewport();
  await expect.poll(() => list.evaluate(el => Math.abs(el.scrollTop))).toBeLessThan(2);

  await list.evaluate(el => { el.scrollTop = -Math.floor((el.scrollHeight - el.clientHeight) / 2); });
  await expect(page.getByRole("button", {name: "Jump to latest"})).toBeVisible();
  const anchor = await list.evaluate(async el => {
    // Land inside a mounted row so both browsers have the same unambiguous anchor.
    const row = [...el.querySelectorAll<HTMLElement>("[data-transcript-key]")].find(node =>
      node.getBoundingClientRect().top >= el.getBoundingClientRect().top)!;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 5;
    await new Promise(requestAnimationFrame);
    return {id: row.dataset.transcriptKey!, y: row.getBoundingClientRect().top - el.getBoundingClientRect().top};
  });
  await tabs.last().click();
  await page.setViewportSize({width: 600, height: 550});
  // Roll the live subscription forward far enough to move the reading row into history.
  for (let i = 0; i < 250; i++) {
    await daemon.emit({type: "message.user", turnId: `later-${i}`, text: "New message while reading history"});
  }
  await tabs.first().click();
  const row = list.locator(`[data-transcript-key="${anchor.id}"]`);
  await expect(row).toBeInViewport();
  await expect.poll(() => row.evaluate((node, y) =>
    Math.abs(node.getBoundingClientRect().top - node.closest(".agent-transcript")!.getBoundingClientRect().top - y), anchor.y)).toBeLessThan(2);
  await expect(page.getByRole("button", {name: "Jump to latest"})).toBeVisible();
});

test("scrolling near the top loads earlier messages and preserves the reading position", async ({page}) => {
  const pending = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, {history: {pageSize: 24, ready: pending.promise}});
  await page.setViewportSize({width: 650, height: 440});
  await page.goto("/");
  await composer(page).fill("Oldest message");
  await sendButton(page).click();
  await expect(page.locator('[data-chat-row="user:turn-1"]')).toHaveText("Oldest message");
  for (let i = 1; i <= 52; i++) {
    await daemon.emit({type: "message.user", turnId: `history-turn-${i}`, text: `Message ${i}`});
  }
  await page.reload();
  const list = page.getByRole("region", {name: "Conversation"});
  const requests = () => daemon.calls.filter(call => call.method === "session.history").length;
  await expect(list.getByText("Message 52", {exact: true})).toBeInViewport();
  await expect(list.getByText("Message 20", {exact: true})).toHaveCount(0);
  const approach = await list.evaluate(el => (el.scrollTop = el.clientHeight - el.scrollHeight + 1.75 * el.clientHeight));
  expect(approach).toBeLessThan(0);
  await expect.poll(requests).toBe(1);
  await list.evaluate(el => { el.scrollTop = el.clientHeight - el.scrollHeight + 120; });
  const anchor = await list.evaluate(el => {
    const top = el.getBoundingClientRect().top;
    const row = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-row]")).find(row => row.getBoundingClientRect().bottom > top)!;
    return {id: row.dataset.chatRow!, y: row.getBoundingClientRect().top};
  });
  pending.resolve();
  await expect(list.getByText("Message 20", {exact: true})).toBeAttached();
  const anchorRow = list.locator(`[data-chat-row="${anchor.id}"]`);
  await expect.poll(() => anchorRow.evaluate((el, y) => Math.abs(el.getBoundingClientRect().top - y), anchor.y)).toBeLessThan(2);
  expect(requests()).toBe(1);
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(list.getByText("Oldest message", {exact: true})).toBeAttached();
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect.poll(() => list.evaluate(el => [el.scrollHeight - el.clientHeight + el.scrollTop, el.querySelector("[data-chat-row]")?.textContent])).toEqual([0, "Oldest message"]);
  expect(requests()).toBe(2);
});

for (const position of ["latest", "history"] as const) {
  test(`splitting and resizing a pane preserves the transcript at ${position}`, async ({ page }) => {
    const daemon = await agentDaemon(page);
    await page.goto("/");
    await composer(page).fill("Start");
    await sendButton(page).click();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    for (let i = 0; i < 60; i++) {
      await daemon.emit({ type: "message.user", turnId: `line-${i}`, text: `Message ${i}` });
    }
    const list = page.getByRole("region", { name: "Conversation" }).first();
    const latest = list.getByText("Message 59", { exact: true });
    await expect(latest).toBeInViewport();
    if (position === "history") {
      await list.evaluate(el => { el.scrollTop = -Math.floor((el.scrollHeight - el.clientHeight) / 2); });
      await expect(page.getByRole("button", { name: "Jump to latest" })).toBeVisible();
    }
    const readingPosition = () => list.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll<HTMLElement>("[data-transcript-key]")]
        .find(node => node.getBoundingClientRect().bottom > top);
      return row && { id: row.dataset.transcriptKey, inset: Math.round(top - row.getBoundingClientRect().top) };
    });
    const anchor = await readingPosition();
    expect(anchor).toBeDefined();
    const checkPosition = async () => {
      if (position === "latest") {
        await expect(latest).toBeInViewport();
        await expect.poll(() => list.evaluate(el => Math.abs(el.scrollTop))).toBeLessThan(2);
      } else {
        await expect.poll(readingPosition).toEqual(anchor);
      }
    };

    await page.getByRole("tab", { name: "Agent" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Split down", exact: true }).click();
    await checkPosition();
    const divider = page.locator(".dv-vertical > .dv-sash-container > .dv-sash").first();
    const sash = await divider.boundingBox();
    if (!sash) throw new Error("Missing pane divider");
    const selection = await page.evaluateHandle(() => {
      const result = { started: false };
      document.addEventListener("selectstart", () => { result.started = true; }, { once: true });
      return result;
    });
    const x = sash.x + sash.width / 2;
    await page.mouse.move(x, sash.y + sash.height / 2);
    await page.mouse.down();
    await page.mouse.move(x - 96, sash.y - 90, { steps: 8 });
    await page.mouse.up();
    expect(await selection.evaluate(result => result.started)).toBe(false);
    await expect.poll(() => divider.evaluate(el => el.getBoundingClientRect().y)).toBeLessThan(sash.y - 60);
    await checkPosition();
  });
}

test("a pane resize can temporarily clamp the transcript without losing its reading position", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({ width: 800, height: 480 });
  await page.goto("/");
  await composer(page).fill("Start a conversation");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  for (let i = 0; i < 30; i++) {
    await daemon.emit({ type: "message.user", turnId: "later-" + i, text: "Later message " + i });
  }
  const list = page.getByRole("region", { name: "Conversation" });
  await expect(list.getByText("Later message 29")).toBeInViewport();
  const offset = await list.evaluate(el => {
    el.scrollTop = -150;
    return el.scrollTop;
  });
  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  await page.setViewportSize({ width: 800, height: 820 });
  await expect.poll(() => list.evaluate(el => Math.abs(el.scrollTop))).toBeLessThan(2);
  await expect(jump).toBeHidden();
  await page.setViewportSize({ width: 800, height: 480 });
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeCloseTo(offset, 0);
  await expect(jump).toBeVisible();
});

test("the first wheel gesture travels its full distance across a folded tail", async ({page}) => {
  const daemon = await agentDaemon(page, {history: {pageSize: 100, delayMs: 45}});
  await page.setViewportSize({width: 1100, height: 900});
  await page.goto("/");
  await composer(page).fill("First");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  daemon.seedEvents([
    {type:"message.assistant", turnId:"turn-1", itemId:"long", text:"Earlier paragraph.\n\n".repeat(150)},
    {type:"message.user", turnId:"next", text:"Investigate"},
    ...longTurn(210,"next"),
    {type:"message.assistant", turnId:"next", itemId:"short", phase:"final", text:"Finished"},
  ]);
  await daemon.emit({type:"session.status", status:"idle", outcome:"completed", turnId:"next"});
  await page.reload();
  const list = page.locator(".agent-transcript");
  await expect(list.getByText("Finished", {exact:true})).toBeVisible();
  await expect(list.getByText("Finished", {exact:true})).toBeInViewport();
  await list.hover();
  const trace = await list.evaluateHandle(el => {
    const stats = {writes:0, reverse:0, delivered:0};
    const native = Object.getOwnPropertyDescriptor(Element.prototype,"scrollTop")!;
    Object.defineProperty(el,"scrollTop",{
      get() {return native.get!.call(el);},
      set(y) {stats.writes++; native.set!.call(el,y);},
    });
    el.addEventListener("wheel",e=>stats.delivered-=(e as WheelEvent).deltaY,{passive:true});
    let last = el.scrollTop;
    el.addEventListener("scroll",()=>{
      stats.reverse = Math.max(stats.reverse, el.scrollTop-last);
      last = el.scrollTop;
    });
    return stats;
  });
  for (const pixels of [15,90,170,265,235,190,155,120,95,70,55,40,30,20,10,5])
    await page.mouse.wheel(0,-pixels);
  await expect.poll(()=>trace.evaluate(t=>t.delivered)).toBe(1565);
  await expect.poll(()=>list.evaluate(el=>-el.scrollTop)).toBe(1565);
  expect(await trace.jsonValue()).toMatchObject({writes:0, reverse:0});

  const jump = page.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  const center = await jump.evaluate(el => el.getBoundingClientRect().top + el.clientHeight / 2);
  const header = list.locator('[data-chat-row="work:next"]');
  async function overlapHeader() {
    await header.evaluate((el, center) => {
      const box = el.getBoundingClientRect();
      el.closest(".agent-transcript")!.scrollTop += box.top + box.height / 2 - center;
    }, center);
    await expect.poll(() => header.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.top + box.height / 2;
    })).toBeCloseTo(center, -1);
  }
  await overlapHeader();
  await jump.click({ trial: true });
  await header.getByRole("button").click({ position: { x: 8, y: 8 } });
  const sticky = list.locator(".agent-work-range[data-expanded] > .agent-transcript-row");
  await expect(sticky).toHaveCSS("background-color", await list.evaluate(el =>
    getComputedStyle(el.closest(".agent-window")!).backgroundColor));
  await overlapHeader();
  await jump.click();
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(0);
});

test("a history prepend inside an expanded turn anchors its first visible activity", async ({page}) => {
  const gate = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page,{history:{pageSize:40,ready:gate.promise}});
  await page.goto("/");
  await composer(page).fill("Investigate");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  daemon.seedEvents(longTurn(70,"turn-1"));
  await daemon.emit({type:"session.status",status:"idle",turnId:"turn-1",outcome:"completed"});
  await page.reload();
  const list = page.locator(".agent-transcript");
  await list.locator(".agent-work-summary-control").click();
  await list.evaluate(el=>el.scrollTop=-el.scrollHeight);
  const first = list.locator("[data-nested]").first();
  await expect(first).toBeInViewport();
  const anchor = await first.evaluate(el=>({key:el.closest<HTMLElement>("[data-transcript-key]")!.dataset.transcriptKey,y:el.getBoundingClientRect().top}));
  gate.resolve();
  await expect(list.getByText("Checking file 0",{exact:true})).toBeAttached();
  const row = list.locator(`[data-transcript-key="${anchor.key}"] [data-nested]`);
  await expect(row).toBeInViewport();
  await expect.poll(()=>row.evaluate(el=>el.getBoundingClientRect().top)).toBeCloseTo(anchor.y,0);
});

test("a folded latest page prefills without input and stays collapsible while streaming", async ({page}) => {
  const daemon = await agentDaemon(page, {history:{pageSize:4, ready:Promise.resolve()}});
  await page.setViewportSize({width: 650, height: 440});
  await page.goto("/");
  await composer(page).fill("Earlier prompt");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  for (let i=0; i<41; i++) {
    await daemon.emit({type:"tool.updated", itemId:"read-"+i, name:"Read", category:"read", status:"completed", turnId:"turn-1"});
  }
  await page.reload();
  const list = page.getByRole("region", {name:"Conversation"});
  await expect(list.locator('[data-chat-row="work:turn-1"]')).toBeInViewport();
  await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  await expect.poll(() => daemon.calls.filter(call => call.method === "session.history").length).toBe(10);
  await expect(list.locator(".agent-transcript-messages")).toBeVisible();
  await expect(list.getByText("Earlier prompt")).toBeInViewport();

  const fold = list.locator('[data-chat-row="work:turn-1"] button');
  await fold.click();
  const middle = list.locator('[data-chat-row="activity:turn-1:read-20"]');
  await expect(middle).toBeAttached();
  const y = await middle.evaluate(row => {
    const el = row.closest(".agent-transcript")!;
    el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - 60;
    return row.getBoundingClientRect().top;
  });
  await daemon.emit({type: "message.delta", turnId: "turn-1", itemId: "reply", delta: "Here is the result."});
  await expect(list.getByText("Here is the result.")).toBeAttached();
  await expect.poll(() => middle.evaluate(row => row.getBoundingClientRect().top)).toBeCloseTo(y, 0);
  await expect(fold).toBeInViewport();
  await fold.click();
  await expect(list.getByText("Here is the result.")).toBeInViewport();
  await expect(middle).toHaveCount(0);
});

test("one flick traverses folded pages without phantom space or retaining the whole turn", async ({ page }) => {
  const pending = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { history: { pageSize: 100, ready: pending.promise } });
  await page.setViewportSize({width: 690, height: 550});
  await page.goto("/");
  await composer(page).fill("Start of long turn");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toBeVisible();
  daemon.seedEvents([
    ...longTurn(1200, "turn-1"),
    {type: "message.assistant", phase: "final", turnId: "turn-1", itemId: "answer", text: wideTable(32, 30)},
    {type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1"},
  ]);
  await page.reload();
  const list = page.locator(".agent-transcript");
  const header = list.locator('[data-chat-row="work:turn-1"]');
  await expect(list.locator("table")).toBeVisible();
  const height = await list.evaluate(el => el.scrollHeight);
  await list.hover();
  await page.mouse.wheel(0, -3000);
  await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight + el.scrollTop)).toBe(0);
  const motion = await header.evaluateHandle(el => {
    const y = el.getBoundingClientRect().top;
    const stats = { frame: 0, drift: 0 };
    const sample = () => {
      const delta = el.isConnected && getComputedStyle(el).visibility === "visible"
        ? Math.abs(el.getBoundingClientRect().top - y) : Infinity;
      stats.drift = Math.max(stats.drift, delta);
      stats.frame = requestAnimationFrame(sample);
    };
    sample();
    return stats;
  });
  pending.resolve();
  await expect(list.getByText("Start of long turn")).toBeAttached();
  expect(await motion.evaluate(stats => {
    cancelAnimationFrame(stats.frame);
    return stats.drift;
  })).toBeLessThanOrEqual(1);
  expect(await list.evaluate(el => el.scrollHeight)).toBeLessThan(height + 100);
  const retained = await page.locator(".agent-transcript-region").getAttribute("data-retained-items");
  expect(Number(retained)).toBeLessThan(600);
  expect(daemon.calls.filter(c => c.method === "session.history")).toHaveLength(12);
});

test("expanded activity stays collapsible across virtual pages and releases before the answer", async ({ page }) => {
  const daemon = await agentDaemon(page, {history: {pageSize: 40, ready: Promise.resolve()}});
  await page.setViewportSize({width: 710, height: 550});
  await page.goto("/");
  await composer(page).fill("Long investigation");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toBeVisible();
  daemon.seedEvents([
    ...longTurn(800, "turn-1"),
    {type: "message.assistant", phase: "final", turnId: "turn-1", itemId: "answer", text: "Final result\n\n" + "More results.\n\n".repeat(30)},
  ]);
  await daemon.emit({type: "session.status", status: "idle", outcome: "completed", turnId: "turn-1"});
  await page.reload();
  const list = page.locator(".agent-transcript");
  const fold = list.locator('[data-chat-row="work:turn-1"] button');
  const offset = () => fold.evaluate(el =>
    el.getBoundingClientRect().top - el.closest(".agent-transcript")!.getBoundingClientRect().top);
  await expect(list.getByText("More results.", {exact: true}).last()).toBeInViewport();
  await list.evaluate(el => {el.scrollTop = -el.scrollHeight;});
  await expect(list.getByText("Long investigation")).toBeAttached();
  await fold.click();
  await expect(list.getByText("Checking file 0", {exact: true})).toBeVisible();
  const midTurn = () => list.evaluate(el => {el.scrollTop = -(el.scrollHeight - el.clientHeight) / 2;});
  await midTurn();
  await expect(list.locator("[data-nested]").first()).toBeAttached();
  await expect(list.getByText("Checking file 0", {exact: true})).toHaveCount(0);
  await expect(fold).toBeInViewport();
  await expect.poll(offset).toBeCloseTo(0, 0);
  await page.setViewportSize({width: 600, height: 480});
  await expect.poll(offset).toBeCloseTo(0, 0);
  await expect(list.locator('[data-chat-row^="activity:turn-1:"]').first()).toBeAttached();
  const resident = await page.locator(".agent-transcript-region").getAttribute("data-retained-items");
  expect(Number(resident)).toBeLessThan(600);
  await list.evaluate(el => {el.scrollTop = 0;});
  await expect(fold).not.toBeInViewport();
  await midTurn();
  await expect(fold).toBeInViewport();
  await fold.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold).toBeFocused();
  await expect(list.locator("[data-nested]")).toHaveCount(0);
  await expect(list.getByText("Final result")).toBeInViewport();
  await expect.poll(offset).toBeCloseTo(0, 0);
});

test("rich output mounts three pane heights ahead while scrolling inside a tall message", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage,
  }));
  await page.route("https://example.test/chart.png", route => route.fulfill({contentType: "image/png", body: previewImage}));
  await page.goto("/");
  await composer(page).fill("Tall message\n".repeat(220));
  await sendButton(page).click();
  const list = page.getByRole("region", {name: "Conversation"});
  const tall = list.locator('[data-chat-row="user:turn-1"]');
  await expect(tall).toBeAttached();
  await daemon.emit({type: "message.assistant", turnId: "turn-1", itemId: "rich", startSequence: 5, startedAt: startAt,
    text: '<div style="height:60px">Ready</div>\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n$y=x$\n\n![Chart](https://example.test/chart.png)'});
  const rich = list.locator('[data-chat-row="assistant:turn-1:rich"]');
  await expect(rich).toBeAttached();
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(rich).toHaveCount(0);

  // Both viewport edges stay inside the same message as the preload boundary moves.
  await tall.evaluate(row => {
    const pane = row.closest(".agent-transcript")!;
    pane.scrollTop += row.getBoundingClientRect().bottom - pane.getBoundingClientRect().top - 3.5 * pane.clientHeight;
  });
  await expect(rich).toBeAttached();
  await expect(rich).not.toBeInViewport();
  await expect(rich.locator(".agent-html-widget")).toHaveCSS("height", "60px");
  await expect(rich.locator(".katex")).toBeAttached();
  for (const name of ["Mermaid diagram", "Chart"]) {
    await expect.poll(() => rich.getByRole("img", {name}).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  }
  await page.setViewportSize({width: 1280, height: 440});
  await expect(rich).toHaveCount(0);
  await page.setViewportSize({width: 1280, height: 800});
  await expect(rich).toBeAttached();
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(rich).toHaveCount(0);
});

test("an inline form retains unsent fields while its row is offscreen", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({width:650, height:440});
  await page.goto("/");
  await composer(page).fill("Connect");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({ type:"request.opened", request:{
    id:"connection", turnId:null, kind:"form", title:"Connect", description:"Enter account",
    fields:[{id:"account", label:"Account", type:"string"}],
  }});
  const account = page.getByRole("textbox", {name:"Account"});
  await account.fill("unsent account");
  await account.blur();
  for (let i=0; i<40; i++) await daemon.emit({type:"message.user", turnId:"form-"+i, text:"Later "+i});
  const list = page.getByRole("region", {name:"Conversation"});
  await list.evaluate(el => { el.scrollTop = 0; });
  await expect(list.getByText("Later 39")).toBeInViewport();
  await expect(account).not.toBeInViewport();
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(account).toBeInViewport();
  await expect(account).toHaveValue("unsent account");
});

async function copyAllRows(page: Page, list: Locator) {
  await list.press(await page.evaluate(()=>/Mac/.test(navigator.platform)?"Meta+a":"Control+a"));
  return list.evaluate(async el=>{
    let result: Promise<string> | undefined;
    Object.defineProperty(navigator.clipboard,"write",{configurable:true,value:async (items:ClipboardItem[])=>{
      result=items[0]!.getType("text/plain").then(blob=>blob.text());
    }});
    el.querySelector("[data-selectable]")!.dispatchEvent(new Event("copy",{bubbles:true,cancelable:true}));
    return result;
  });
}

test("virtualized rows keep text selection and copy the entire revealed transcript", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({width:650,height:440});
  await page.goto("/");
  await composer(page).fill("First copy row");
  await sendButton(page).click();
  await expect(page.locator('[data-chat-row="user:turn-1"]')).toHaveText("First copy row");
  for (let i=1;i<=40;i++) {
    await daemon.emit({type:"message.user",turnId:"copy-"+i,text:"Copy row "+i});
  }
  const list=page.getByRole("region",{name:"Conversation"});
  const last=list.getByText("Copy row 40",{exact:true});
  await expect(last).toBeInViewport();
  await last.evaluate(el=>{
    const range=document.createRange();
    range.selectNodeContents(el);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await list.evaluate(el=>{el.scrollTop = -el.scrollHeight;});
  await expect(list.getByText("First copy row",{exact:true})).toBeInViewport();
  expect(await page.evaluate(()=>document.getSelection()?.toString())).toBe("Copy row 40");
  const copied = await copyAllRows(page, list);
  expect(copied).toContain("First copy row");
  expect(copied).toContain("Copy row 20");
  expect(copied).toContain("Copy row 40");
});

for (const mode of ["settled", "streaming", "settles during copy", "settles deferred", "becomes a question"] as const) test(`copying all mounted rows reads complete deferred text (${mode})`, async ({page}) => {
  const text = "a deferred reply ".repeat(1300) + "complete ending";
  const commentary = "Checking the result. ".repeat(1000) + "full commentary ending";
  const corrected = "Corrected opening. " + text + " Corrected final answer";
  const ready = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, {
    itemFields: {text:mode === "settles deferred" ? corrected : mode === "becomes a question" ? commentary : text}, itemReadReady:ready.promise,
    streamingPage: async offset => {
      await ready.promise;
      const newer = text + " appended after selection";
      if (mode === "streaming") return {text:newer.slice(offset, offset + 4096), length:newer.length};
    },
  });
  await page.goto("/");
  await composer(page).fill("Show reply");
  await sendButton(page).click();
  await expect(composer(page)).toHaveValue("");
  const sessionId = String(daemon.calls.find(call => call.method === "session.send")!.params.sessionId);
  const item = {type:"message.assistant" as const,sessionId,sequence:4,at:startAt,startSequence:4,startedAt:startAt,
    revision:4,id:"assistant:turn-1:long",turnId:"turn-1",itemId:"long",text:text.slice(0,2048),deferred:true as const};
  if (mode === "becomes a question") {
    await daemon.emit({type:"conversation.item",item:{...item, id:"assistant:turn-1:commentary", itemId:"commentary",
      phase:"commentary", text:commentary.slice(0,2048)}});
    item.sequence = item.startSequence = item.revision = 5;
  }
  await daemon.emit({type:"conversation.item",item: mode === "settled" ? item : {...item,streaming:true,textLength:text.length}});
  const list = page.getByRole("region",{name:"Conversation"});
  await list.press(await page.evaluate(()=>/Mac/.test(navigator.platform)?"Meta+a":"Control+a"));
  const copied = list.evaluate(el => {
    let result: Promise<string> | undefined;
    Object.defineProperty(navigator.clipboard, "write", {configurable:true, value: async (items:ClipboardItem[]) => {
      result = items[0]!.getType("text/plain").then(blob => blob.text());
    }});
    el.querySelector("[data-selectable]")!.dispatchEvent(new Event("copy", {bubbles:true, cancelable:true}));
    return result;
  });
  try {
    const method = mode === "settled" ? "session.item.read" : "session.item.text";
    await expect.poll(() => daemon.calls.filter(c => c.method === method).length).toBe(2);
    if (mode === "settles during copy") await daemon.emit({type:"conversation.item",item:{...item, revision:5, text:"Corrected final answer", deferred:undefined}});
    if (mode === "settles deferred") await daemon.emit({type:"conversation.item",item:{...item, revision:5, text:corrected.slice(0,2048)}});
    if (mode === "becomes a question") await daemon.emit({type:"request.opened",request:{id:"async:turn-1:long",turnId:"turn-1",
      kind:"question",responseMode:"message",questions:[{id:"question", prompt:"Choose a color", allowOther:true}]}});
  } finally { ready.resolve(); }
  const result = await copied;
  if (mode === "becomes a question") {
    expect(result).toContain("Show reply");
    expect(result).not.toContain("a deferred reply");
    expect(result).not.toContain("Choose a color");
    expect(result?.includes(commentary)).toBe(true);
    expect(result).not.toContain("Worked");
  } else if (mode === "settles deferred") {
    expect(result?.includes(corrected)).toBe(true);
    expect(daemon.calls.filter(c => c.method === "session.item.read").every(c => c.params.revision === 5)).toBe(true);
  } else {
    expect(result?.includes(mode === "settles during copy" ? "Corrected final answer" : "complete ending")).toBe(true);
  }
  expect(result?.includes("appended after selection")).toBe(false);
  if (mode === "streaming") await expect(list).toContainText("complete ending");
});

test("copying deferred activity from an older page preserves the mounted turn label", async ({page}) => {
  await page.goto("/");
  const copied = await page.evaluate(async () => {
    const modulePath = "/src/windows/agent/copyTranscript.tsx";
    const {copyRevealedText} = await import(modulePath);
    const scope = {sessionId:"session", turnId:"turn", at:"2026-01-01T00:00:00Z"};
    const activity = {...scope, id:"activity:turn:read", type:"tool.updated", category:"read", name:"Read",
      itemId:"read", status:"running", sequence:2, revision:2, deferred:true};
    const answer = {...scope, id:"assistant:turn:reply", itemId:"reply", type:"message.assistant", text:"Answer", sequence:201, revision:201};
    const history = {revealedPages: () => async function* () { yield [activity]; yield [answer]; }};
    const bytes = JSON.stringify({paths:["first.txt","second.txt"]});
    const client = {request: async () => ({size:bytes.length, data:btoa(bytes)})};
    const data = {session:{id:"session", turnId:"turn"}, activeTurn:{id:"turn", startedAt:scope.at}, items:[activity,answer]};
    const body = await copyRevealedText(history, client, data, new Set(["work:turn"]), new Map([["work:turn", "Worked for 0s"]]), new Set());
    return body.text();
  });
  expect(copied).toContain("Worked for 0s");
  expect(copied).toContain("Reading 2 files");
  expect(copied).toContain("Answer");
});

test("transcript copy folds and labels a turn across page boundaries", async ({page}) => {
  await page.goto("/");
  const [complete, active] = await page.evaluate(async () => {
    const modulePath = "/src/windows/agent/copyTranscript.tsx";
    const {copyRevealedText} = await import(modulePath);
    const scope = {turnId:"turn", sessionId:"session", at:"2026-01-01T00:00:00Z"};
    const user = {...scope, id:"user", type:"message.user", text:"Question", sequence:1};
    const thought = {...scope, id:"thought", type:"message.assistant", phase:"commentary", text:"Hidden commentary", sequence:2};
    const answer = {...scope, id:"answer", type:"message.assistant", phase:"final", text:"Visible answer", sequence:3};
    const outcome = {...scope, id:"outcome", type:"session.status", outcome:"completed", at:"2026-01-01T00:00:12Z", sequence:4};
    async function copy(live: boolean) {
      const history = {revealedPages: () => async function* () { yield [user]; yield [thought]; yield [answer]; if (!live) yield [outcome]; }};
      const data = {session:{id:"session", turnId:live ? "turn" : null}, items:[]};
      return (await copyRevealedText(history, {}, data, new Set(), new Map(), new Set())).text();
    }
    return Promise.all([copy(false), copy(true)]);
  });
  expect(complete).toMatch(/Question\s+Worked for 12s\s+Visible answer/);
  expect(complete).not.toContain("Hidden commentary");
  expect(active).not.toContain("Hidden commentary");
  expect(active).toContain("Visible answer");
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
  await transcript.evaluate(element => { element.scrollTop = -element.scrollHeight; });
  await expect(code).toBeInViewport();
  await expect.poll(() => code.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(0);
  await code.hover();
  await page.mouse.wheel(400, 0);
  await expect.poll(() => code.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  await expect.poll(() => transcript.evaluate(element => element.scrollHeight - element.clientHeight + element.scrollTop)).toBe(0);
  // Vertical scrolling over a horizontal-only code block still moves the transcript.
  await page.mouse.wheel(0, 250);
  await expect.poll(() => transcript.evaluate(element => element.scrollHeight - element.clientHeight + element.scrollTop)).toBeGreaterThan(0);
  await transcript.evaluate(element => { element.scrollTop = 0; });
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
  await expect.poll(async () => (await original.locator(".agent-composer").boundingBox())?.width).toBeLessThan(290);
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

  // The Markdown can mount before the virtualizer measures its height.
  const inset = 55;
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(inset);
  await transcript.evaluate((el, y) => { el.scrollTop = el.clientHeight - el.scrollHeight + y; }, inset);
  const jump = original.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  const position = await transcript.evaluate((element) => element.scrollHeight - element.clientHeight + element.scrollTop);
  expect(position).toBeCloseTo(inset, 0);
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "tail", delta: "A new streamed line." });
  await expect(original.getByText("A new streamed line.")).toBeAttached();
  expect(await transcript.evaluate((element) => element.scrollHeight - element.clientHeight + element.scrollTop)).toBeCloseTo(position, 0);
  await jump.click();
  await expect(jump).toHaveCount(0);

  await transcript.hover();
  const bottom = await transcript.evaluate(element => element.scrollTop);
  await page.mouse.wheel(0, -12);
  await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeLessThan(bottom);
  const nearBottom = await transcript.evaluate(element => element.scrollHeight - element.clientHeight + element.scrollTop);
  await daemon.emit({type:"message.delta", turnId:"turn-1", itemId:"tail", delta:"\n\nAnother paragraph while reading."});
  await expect(original.getByText("Another paragraph while reading.")).toBeAttached();
  await expect.poll(() => transcript.evaluate(element => element.scrollHeight - element.clientHeight + element.scrollTop)).toBeCloseTo(nearBottom, 0);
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
  await expect(ordinary).not.toHaveAttribute("title");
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

test("turn controls keep their positions and shortcuts target the current turn", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Claude");
  const message = composer(page);
  await message.fill("Start");
  await message.press("Enter");
  const tools = page.locator(".agent-composer-tools");
  const stop = tools.getByRole("button", { name: "Stop", exact: true });
  const queue = tools.getByRole("button", { name: "Queue follow-up" });
  const steer = tools.getByRole("button", { name: "Steer", exact: true });
  await expect(stop).toBeEnabled();
  await expect(queue).toBeDisabled();
  await expect(steer).toBeDisabled();
  const controls = tools.locator(":scope > .agent-turn-button");
  const positions = () => controls.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
  const before = await positions();
  await expect(controls).toHaveCount(3);
  await expect(tools.locator(".agent-folder + .agent-context-meter + [aria-label=Stop] + [aria-label='Queue follow-up'] + [aria-label=Steer]")).toBeVisible();
  await message.fill("Guidance");
  await expect(steer).toBeEnabled();
  await expect(queue).toBeEnabled();
  expect(await positions()).toEqual(before);
  await message.press("Enter");
  await expect(message).toHaveValue("");
  await message.fill("Later");
  await message.press("ControlOrMeta+Enter");
  await expect(message).toHaveValue("");
  await daemon.emit({ type:"session.status", status:"waiting", turnId:"turn-1" });
  await message.fill("While waiting");
  await expect(steer).toBeDisabled();
  await expect(queue).toBeEnabled();
  await message.press("Enter");
  await expect(message).toHaveValue("");
  const sends = daemon.calls.filter(call => call.method === "session.send");
  expect(sends.map(call => call.params.delivery)).toEqual([undefined, "steer", "queue", "queue"]);
  expect(sends[1]?.params.expectedTurnId).toBe("turn-1");
  await tools.getByRole("button", {name:"Connections"}).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", {name:"Connections"})).toHaveCount(0);
  expect(daemon.calls.some(call => call.method === "session.interrupt")).toBe(false);
  await stop.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Stop (Escape)");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  expect(daemon.calls.filter(call => call.method === "session.interrupt").map(call => call.params.turnId)).toEqual(["turn-1"]);
});

test("the composer footer keeps one row and restores controls when widened", async ({ page }) => {
  await agentDaemon(page, { parity: true, advanced: true });
  await page.goto("/");
  await selectProvider(page, "Claude");
  await composer(page).fill("Start");
  await composer(page).press("Enter");
  const pane = page.locator(".agent-window");
  const footer = pane.locator(".agent-composer-tools");
  await expect(footer.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  const options = footer.locator(".agent-context > button:visible");
  const allOptions = await options.count();
  for (const width of [150, 186, 230, 280, 350, 420, 760]) {
    await pane.evaluate((node, width) => { node.style.width = width + "px"; }, width);
    await expect(footer.locator(".agent-turn-button:visible")).toHaveCount(3);
    expect(await footer.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const controls = Array.from(node.querySelectorAll("button, [role=progressbar]"), el => el.getBoundingClientRect())
        .filter(rect => rect.width > 0);
      const oneRow = Math.max(...controls.map(rect => rect.top)) < Math.min(...controls.map(rect => rect.bottom));
      return oneRow && controls.every((rect, i) => rect.left >= (controls[i - 1]?.right ?? bounds.left) && rect.right <= bounds.right);
    }), `footer at ${width}px`).toBe(true);
    if (width === 150) expect(await options.count()).toBeLessThan(allOptions);
  }
  await expect(options).toHaveCount(allOptions);
});

test("clearing the active draft keeps attachments and leaves undo and redo to the editor", async ({ page }) => {
  await agentDaemon(page, { parity:true });
  await page.goto("/");
  await selectProvider(page,"Claude");
  await composer(page).fill("Left draft");
  await page.getByRole("tab", {name:"Agent"}).click({button:"right"});
  await page.getByRole("menuitem", {name:"Split right"}).click();
  const right = page.locator(".agent-window").last();
  const field = right.getByRole("textbox", {name:"Message"});
  await right.getByRole("button", {name:"Attach files"}).click();
  await field.fill("Right");
  await field.press("Shift+Enter");
  await page.keyboard.type("draft");
  await right.getByRole("region",{name:"Conversation"}).click();
  await page.keyboard.press("Control+c");
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await expect(right.getByRole("button",{name:"Remove diagram.png"})).toBeVisible();
  for (const shiftKey of [false, true]) {
    const handledByApp = await field.evaluate((element, shiftKey) => {
      const mac = /Mac/.test(navigator.platform);
      const event = new KeyboardEvent("keydown", { key: "z", metaKey: mac, ctrlKey: !mac, shiftKey, bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, shiftKey);
    expect(handledByApp).toBe(false);
  }
  await expect(composer(page).first()).toHaveValue("Left draft");
});

test("Windows copy takes precedence over clearing a draft when text is selected", async ({page}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", {value:"Win32"}));
  await agentDaemon(page);
  await page.goto("/");
  const field = composer(page);
  await field.fill("Keep selection");
  await field.evaluate(node => (node as HTMLTextAreaElement).select());
  await field.press("Control+c");
  await expect(field).toHaveValue("Keep selection");
  await field.press("ArrowRight");
  await field.press("Control+c");
  await expect(field).toHaveValue("");
});

test("attach, steer, queue and remove follow-ups through capability-driven composer", async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  await page.getByRole("button", { name: "Attach files" }).click();
  await expect(page.getByRole("button", { name: "Remove diagram.png" })).toBeVisible();
  await expect(page.locator(".agent-attachment-thumb img")).toBeVisible();
  await expect.poll(()=>page.locator(".agent-attachment-thumb img").evaluate((image:HTMLImageElement)=>image.naturalWidth)).toBe(320);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/composer-attachment.png`});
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
  await expect(page.getByRole("status",{name:"Guidance queued by provider"})).toBeVisible();
  const sent = daemon.calls.filter(c => c.method === "session.send");
  expect(sent.map(c => c.params.delivery)).toEqual([undefined, "queue", "steer"]);
  expect(sent[2]?.params.expectedTurnId).toBe("turn-1");
  await daemon.emit({ type: "message.delivery", turnId: "turn-1", clientMessageId: String(sent[2]?.params.clientMessageId), steering: { status: "applied" } });
  await expect(page.locator(".agent-message-status")).toHaveCount(0);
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


test("steering delivery is delayed, outside the bubble and layout-stable", async ({page}) => {
  const daemon = await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Begin work");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  const send = (id:string) => daemon.emit({type:"message.user",turnId:"turn-1",clientMessageId:id,text:"OK",steering:{status:"pending"}});
  const delivery = (id:string,status:"accepted"|"applied"|"rejected"|"uncertain") => daemon.emit({type:"message.delivery",turnId:"turn-1",clientMessageId:id,steering:{status}});
  await send("fast");
  const fast = page.locator('[data-chat-row="user:fast"]');
  await expect(fast.locator(".agent-message-status")).toBeAttached();
  await expect(fast.locator(".agent-message-status")).toBeHidden();
  await delivery("fast","accepted");
  await delivery("fast","applied");
  await expect(fast.locator(".agent-message-status")).toHaveCount(0);

  await send("slow");
  const slow = page.locator('[data-chat-row="user:slow"]');
  const bubble = slow.locator(".agent-message-content");
  const status = slow.locator(".agent-message-status");
  await expect(bubble).toBeVisible();
  const initial = await bubble.boundingBox();
  const height = await slow.evaluate(el=>el.getBoundingClientRect().height);
  await delivery("slow","accepted");
  await expect(status).toHaveAccessibleName("Guidance queued by provider");
  await expect(status).toBeVisible();
  const label = await status.boundingBox();
  expect(label!.x+label!.width).toBeLessThan(initial!.x);
  await status.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Guidance queued by provider");
  expect(await slow.evaluate(el=>el.getBoundingClientRect().height)).toBe(height);
  await delivery("slow","applied");
  await expect(status).toHaveCount(0);
  expect(await bubble.boundingBox()).toEqual(initial);

  await send("failed");
  await delivery("failed","rejected");
  const failure = page.locator('[data-chat-row="user:failed"] .agent-message-status');
  await expect(failure).toBeVisible();
  await expect(failure).toHaveAccessibleName("Guidance was not delivered");
  await delivery("failed","uncertain");
  await expect(failure).toHaveAccessibleName("Guidance delivery unconfirmed");
  expect(await failure.evaluate(el=>getComputedStyle(el).color)).toBe(await page.evaluate(()=>{
    const sample = document.createElement("span");
    sample.style.color = "var(--status-warning)";
    document.body.append(sample);
    const color = getComputedStyle(sample).color;
    sample.remove();
    return color;
  }));
});


for (const messageMode of [false, true]) test(`${messageMode ? "Asynchronous" : "Synchronous"} questions use the same compact form and preserve step drafts`, async ({page}) => {
  const daemon = await agentDaemon(page, {parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  if (!messageMode) await daemon.emit({type:"session.status",status:"waiting",turnId:"turn-1"});
  await daemon.emit({type:"request.opened",request:{
    id:"multi-question",kind:"question",turnId:"turn-1",...(messageMode && {responseMode:"message" as const}),
    questions:[
      {id:"color",prompt:"Pick a color",options:[{id:"blue",label:"Blue"},{id:"green",label:"Green"}]},
      {id:"features",prompt:"Choose features",multiple:true,allowOther:true,options:[{id:"layout",label:"Layout"},{id:"style",label:"Style"}]},
      {id:"note",prompt:"Additional note"},
    ],
  }});
  const card = page.getByRole("region",{name:"Agent questions"});
  const nav = card.getByRole("group",{name:"Question navigation"});
  const next = nav.getByRole("button",{name:"Next question"});
  const previous = nav.getByRole("button",{name:"Previous question"});
  await expect(card.getByText("Answer when ready",{exact:true})).toHaveCount(0);
  await expect(nav.getByText("1/3",{exact:true})).toBeVisible();
  await expect(card.getByText("Choose features",{exact:true})).toHaveCount(0);
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
  await expect(card.getByRole("button",{name:"Submit answers"})).toHaveCount(0);
  const firstDot=nav.getByRole("button",{name:"Question 1 of 3"});
  const accent=await page.evaluate(()=>{
    const probe=document.createElement("span");
    probe.style.color="var(--accent)";
    document.body.append(probe);
    const color=getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const dotFill=(dot:ReturnType<Page["locator"]>)=>dot.evaluate(element=>getComputedStyle(element,"::before").backgroundColor);
  await expect(firstDot).toHaveAttribute("aria-current","step");
  const dotStyle=(dot:ReturnType<Page["locator"]>)=>dot.evaluate(element=>{
    const style=getComputedStyle(element,"::before");
    return {width:parseFloat(style.width),outline:style.outlineStyle};
  });
  const currentDotStyle=await dotStyle(firstDot);
  expect(currentDotStyle.outline).toBe("none");
  expect(currentDotStyle.width).toBeGreaterThan((await dotStyle(nav.getByRole("button",{name:"Question 2 of 3"}))).width);
  expect(await dotFill(firstDot)).not.toBe(accent);
  await next.click();
  await expect(nav.getByText("2/3",{exact:true})).toBeVisible();
  await expect(firstDot).not.toHaveAttribute("aria-current");
  await expect(firstDot).not.toHaveAttribute("data-answered");
  await previous.click();
  await card.getByRole("radio",{name:"Blue"}).click();
  const answeredDot=nav.getByRole("button",{name:"Question 1 of 3, answered"});
  await expect(nav.getByText("2/3",{exact:true})).toBeVisible();
  await expect(answeredDot).not.toHaveAttribute("aria-current");
  expect(await dotFill(answeredDot)).toBe(accent);
  await card.getByRole("checkbox",{name:"Layout"}).check();
  const otherOption=card.getByRole("checkbox",{name:"Other",exact:true});
  const other=card.getByRole("textbox",{name:"Other answer for Choose features"});
  await expect(other).toHaveAttribute("placeholder","Other");
  await otherOption.check();
  await expect(other).toBeFocused();
  await other.fill("Accessibility");
  await previous.click();
  await expect(card.getByRole("radio",{name:"Blue"})).toBeChecked();
  await card.getByRole("radio",{name:"Blue"}).click();
  await expect(card.getByRole("checkbox",{name:"Layout"})).toBeChecked();
  await expect(otherOption).toBeChecked();
  await expect(other).toHaveValue("Accessibility");
  await next.click();
  await expect(nav.getByText("3/3",{exact:true})).toBeVisible();
  const note=card.getByRole("textbox",{name:"Additional note"});
  await expect(note).toBeFocused();
  await note.fill("Keep it simple");
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
  await note.press("Enter");
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>call.params.response)).toEqual([
    {answers:{color:["blue"],features:["layout","Accessibility"],note:["Keep it simple"]}},
  ]);
});

test("question navigation remains centered and stable across count digit changes", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"eleven",kind:"question",turnId:"turn-1",responseMode:"message",
    questions:Array.from({length:11},(_,i)=>({id:String(i),prompt:`Question ${i+1}`,options:[{id:"yes",label:"Yes"},{id:"no",label:"No"}]}))}});
  const card=page.getByRole("region",{name:"Agent questions"});
  const nav=card.getByRole("group",{name:"Question navigation"});
  const dismiss=card.getByRole("button",{name:"Dismiss"});
  await expect(dismiss).toBeVisible();
  await expect(dismiss).toHaveText("");
  await nav.getByRole("button",{name:"Question 9 of 11"}).click();
  await expect(nav.getByText("9/11",{exact:true})).toBeVisible();
  const layout=async()=>Promise.all([nav,nav.locator(".agent-question-count"),nav.getByRole("button",{name:"Next question"})].map(el=>el.boundingBox()));
  const before=await layout();
  const bounds=(await card.boundingBox())!;
  const close=(await dismiss.boundingBox())!;
  expect(Math.abs(before[0]!.x+before[0]!.width/2-(bounds.x+bounds.width/2))).toBeLessThan(1);
  expect(close.x+close.width).toBeGreaterThan(bounds.x+bounds.width-20);
  expect(close.y).toBeLessThan(bounds.y+20);
  await nav.getByRole("button",{name:"Next question"}).click();
  await expect(nav.getByText("10/11",{exact:true})).toBeVisible();
  expect(await layout()).toEqual(before);
  await dismiss.click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.findLast(call=>call.method==="session.respond")?.params).toMatchObject({requestId:"eleven",response:{cancel:true}});
});

test("custom answers advance on Enter and the last unanswered question submits without wrapping", async ({page}) => {
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"skip-question",kind:"question",turnId:"turn-1",responseMode:"message",questions:[
    {id:"first",prompt:"First choice",options:[{id:"one",label:"One"}]},
    {id:"custom",prompt:"Second choice",allowOther:true,options:[{id:"two",label:"Two"}]},
    {id:"last",prompt:"Last choice",options:[{id:"three",label:"Three"}]},
  ]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  const next=card.getByRole("button",{name:"Next question"});
  await next.click();
  const field=card.getByRole("textbox",{name:"Other answer for Second choice"});
  const radio=card.getByRole("radio",{name:"Other",exact:true});
  await radio.click();
  await expect(radio).toBeChecked();
  await expect(field).toBeFocused();
  await field.press("Enter");
  await expect(card.getByText("Second choice",{exact:true})).toBeVisible();
  await field.fill("A custom answer");
  await expect(card.getByText("Second choice",{exact:true})).toBeVisible();
  await field.press("Enter");
  await expect(card.getByText("Last choice",{exact:true})).toBeVisible();
  const three=card.getByRole("radio",{name:"Three"});
  await three.click();
  await expect(three).toBeChecked();
  await expect(card.getByText("Last choice",{exact:true})).toBeVisible();
  await expect(next).toBeDisabled();
  await three.press("ArrowRight");
  await expect(card.getByText("Last choice",{exact:true})).toBeVisible();
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
  await card.getByRole("button",{name:"Question 1 of 3",exact:true}).click();
  await expect(card.getByText("First choice",{exact:true})).toBeVisible();
  await card.getByRole("radio",{name:"One"}).click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>call.params.response)).toEqual([
    {answers:{first:["one"],custom:["A custom answer"],last:["three"]}},
  ]);
});

test("confirming the last unanswered multi-select question submits from any position", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"last-unanswered",kind:"question",turnId:"turn-1",responseMode:"message",questions:[
    {id:"scope",prompt:"Which scope?",options:[{id:"ui",label:"UI"}]},
    {id:"features",prompt:"Which features?",multiple:true,options:[{id:"tests",label:"Tests"},{id:"docs",label:"Docs"}]},
    {id:"format",prompt:"Which format?",options:[{id:"plain",label:"Plain"}]},
  ]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  await card.getByRole("radio",{name:"UI"}).click();
  await card.getByRole("button",{name:"Next question"}).click();
  await card.getByRole("radio",{name:"Plain"}).click();
  await expect(card.getByRole("button",{name:"Next question"})).toBeDisabled();
  await card.getByRole("button",{name:"Previous question"}).click();
  await card.getByRole("checkbox",{name:"Tests"}).check();
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
  await card.getByRole("button",{name:"Finish questions"}).click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>call.params.response)).toEqual([
    {answers:{scope:["ui"],features:["tests"],format:["plain"]}},
  ]);
});

test("a single multi-select question confirms selections with its arrow instead of a submit button", async ({page}) => {
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me a question");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"multiple",kind:"question",turnId:"turn-1",responseMode:"message",questions:[
    {id:"choices",prompt:"Which features?",multiple:true,allowOther:true,options:[{id:"one",label:"One"},{id:"two",label:"Two"}]},
  ]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  const confirm=card.getByRole("button",{name:"Confirm selections"});
  await expect(confirm).toBeDisabled();
  await card.getByRole("checkbox",{name:"One"}).check();
  await card.getByRole("checkbox",{name:"Two"}).check();
  await expect(confirm).toBeEnabled();
  const field=card.getByPlaceholder("Other",{exact:true});
  await field.click();
  await expect(card.getByRole("checkbox",{name:"Other",exact:true})).toBeChecked();
  await expect(confirm).toBeDisabled();
  await field.fill("Three");
  await expect(confirm).toBeEnabled();
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
  await confirm.click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>call.params.response)).toEqual([
    {answers:{choices:["one","two","Three"]}},
  ]);
});

test("question navigation stays above the composer with a separately scrolling body", async ({page}) => {
  const daemon=await agentDaemon(page,{parity:true});
  await page.setViewportSize({width:650,height:400});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{
    id:"varying-height",kind:"question",turnId:"turn-1",responseMode:"message",questions:[
      {id:"long",prompt:"First question",options:Array.from({length:12},(_,i)=>({id:String(i),label:`Option ${i+1}`}))},
      {id:"short",prompt:"Second question",options:[{id:"a",label:"A"},{id:"b",label:"B"}]},
      {id:"equal",prompt:"Third question",options:[{id:"a",label:"A"},{id:"b",label:"B"}]},
    ],
  }});
  const card=page.getByRole("region",{name:"Agent questions"});
  const transcript=page.getByRole("region",{name:"Conversation"});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"final",phase:"final",startSequence:4,startedAt:startAt,
    text:Array.from({length:25},(_,i)=>`Response paragraph ${i}\n\n`).join("")});
  await daemon.emit({type:"session.status",turnId:"turn-1",status:"idle",outcome:"completed",startedAt:startAt});
  await expect(transcript.getByRole("region",{name:"Agent questions"})).toHaveCount(0);
  const cardBounds=(await card.boundingBox())!;
  const composerBounds=(await page.locator(".agent-composer").boundingBox())!;
  expect(composerBounds.y).toBeGreaterThan(cardBounds.y+cardBounds.height);
  const next=card.getByRole("button",{name:"Next question"});
  const previous=card.getByRole("button",{name:"Previous question"});
  const body=card.locator(".agent-question-body");
  await expect.poll(()=>body.evaluate(el=>el.scrollHeight > el.clientHeight)).toBe(true);
  await body.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await expect(card.getByText("First question",{exact:true})).not.toBeInViewport();
  await expect(next).toBeInViewport();
  await expect(composer(page)).toBeInViewport();
  await transcript.evaluate(el=>{el.scrollTop = -el.scrollHeight;});
  await expect(page.getByRole("button",{name:"Jump to latest"})).toBeVisible();
  await next.click();
  await expect(card.getByText("Second question",{exact:true})).toBeInViewport();
  await expect(card).toBeInViewport({ratio:0.98});
  await next.click();
  await expect(card.getByText("Third question",{exact:true})).toBeInViewport();
  await previous.click();
  await previous.click();
  await expect(card.getByText("First question",{exact:true})).toBeInViewport();
  await card.getByRole("radio",{name:"Option 12",exact:true}).click();
  await expect(card).toBeInViewport({ratio:0.98});
  expect(await transcript.evaluate(el=>el.scrollHeight - el.clientHeight + el.scrollTop)).toBeLessThan(2);
  await page.getByRole("button",{name:"Jump to latest"}).click();
  await expect(transcript.getByText("Response paragraph 24",{exact:true})).toBeInViewport();
});

test("pending question forms advance in request order without replacing the active draft", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  const card=page.getByRole("region",{name:"Agent questions"});
  await daemon.emit({type:"request.opened",request:{id:"first",kind:"question",turnId:"turn-1",responseMode:"message",
    questions:[{id:"answer",prompt:"First request"}]}});
  const first=card.getByRole("textbox",{name:"First request"});
  await first.fill("My first answer");
  await daemon.emit({type:"request.opened",request:{id:"second",kind:"question",turnId:"turn-1",
    questions:[{id:"answer",prompt:"Second request",options:[{id:"a",label:"A"}]}]}});
  await expect(card).toHaveCount(1);
  await expect(card.getByText("2 pending",{exact:true})).toBeVisible();
  await expect(first).toHaveValue("My first answer");
  await expect(card.getByText("Second request",{exact:true})).toHaveCount(0);
  await expect(page.getByRole("button",{name:/^Review requests?/})).toHaveCount(0);
  await first.press("Enter");
  await expect(card.getByText("Second request",{exact:true})).toBeVisible();
  await expect(card.getByText("2 pending",{exact:true})).toHaveCount(0);
  await card.getByRole("radio",{name:"A"}).click();
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>[call.params.requestId,call.params.response])).toEqual([
    ["first",{answers:{answer:["My first answer"]}}],
    ["second",{answers:{answer:["a"]}}],
  ]);
});

test("question arrow keys only highlight and Enter selects; text editing stays native", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Ask me questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"keys",kind:"question",turnId:"turn-1",responseMode:"message",questions:[
    {id:"scope",prompt:"Which scope?",options:[{id:"ui",label:"UI"},{id:"all",label:"All"}]},
    {id:"features",prompt:"Which features?",multiple:true,options:[{id:"tests",label:"Tests"},{id:"docs",label:"Docs"}]},
    {id:"format",prompt:"Which format?",allowOther:true,options:[{id:"plain",label:"Plain"}]},
  ]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  const ui=card.getByRole("radio",{name:"UI"});
  const all=card.getByRole("radio",{name:"All"});
  const selectedBackground=await page.evaluate(()=>{
    const probe=document.createElement("span");
    probe.style.background="var(--surface-selected)";
    document.body.append(probe);
    const color=getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  const row=(input:ReturnType<Page["locator"]>)=>input.locator("..");
  await expect(ui).toBeFocused();
  await expect(ui).not.toBeChecked();
  await expect(row(ui)).toHaveCSS("background-color",selectedBackground);
  await expect(row(ui)).toHaveCSS("outline-style","none");
  await expect(ui).toHaveCSS("outline-style","none");
  const currentDot=card.getByRole("button",{name:"Question 1 of 3",exact:true});
  await currentDot.focus();
  await expect(currentDot).toHaveCSS("outline-style","none");
  await currentDot.click();
  await expect(ui).toBeFocused();
  await expect(row(ui)).toHaveCSS("background-color",selectedBackground);
  await page.keyboard.press("ArrowDown");
  await expect(all).toBeFocused();
  await expect(row(all)).toHaveCSS("background-color",selectedBackground);
  await expect(all).toHaveCSS("outline-style","none");
  await expect(row(ui)).not.toHaveCSS("background-color",selectedBackground);
  await expect(all).not.toBeChecked();
  await expect(ui).not.toBeChecked();
  await expect(currentDot).not.toHaveAttribute("data-answered");
  await expect(card.getByText("1/3",{exact:true})).toBeVisible();
  await page.keyboard.press("ArrowUp");
  await expect(ui).toBeFocused();
  await expect(ui).not.toBeChecked();
  await page.keyboard.press("ArrowRight");
  const tests=card.getByRole("checkbox",{name:"Tests"});
  const docs=card.getByRole("checkbox",{name:"Docs"});
  await expect(tests).toBeFocused();
  await expect(row(tests)).toHaveCSS("background-color",selectedBackground);
  await page.keyboard.press("ArrowDown");
  await expect(docs).toBeFocused();
  await expect(row(docs)).toHaveCSS("background-color",selectedBackground);
  await expect(docs).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(docs).toBeChecked();
  await page.keyboard.press("ArrowLeft");
  await expect(ui).not.toBeChecked();
  await expect(ui).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(docs).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(ui).toBeChecked();
  await page.keyboard.press("ArrowDown");
  await expect(all).toBeFocused();
  await expect(all).not.toBeChecked();
  await expect(ui).toBeChecked();
  await page.keyboard.press("Enter");
  await expect(docs).toBeFocused();
  await page.keyboard.press("Enter");
  const other=card.getByRole("radio",{name:"Other",exact:true});
  await page.keyboard.press("ArrowDown");
  await expect(other).not.toBeChecked();
  await expect(other).toBeFocused();
  await expect(card.getByText("3/3",{exact:true})).toBeVisible();
  await page.keyboard.press("Enter");
  const text=card.getByRole("textbox",{name:"Other answer for Which format?"});
  await expect(text).toBeFocused();
  await expect(other).toBeChecked();
  await text.fill("Custom");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowUp");
  await expect(text).toBeFocused();
  await expect(card.getByText("3/3",{exact:true})).toBeVisible();
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
  await text.press("Enter");
  await expect(card).toHaveCount(0);
  expect(daemon.calls.filter(call=>call.method==="session.respond").map(call=>call.params.response)).toEqual([
    {answers:{scope:["all"],features:["docs"],format:["Custom"]}},
  ]);
});

test("an asynchronous question does not steal a normal message's caret", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Start");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await composer(page).fill("Another message");
  await daemon.emit({type:"request.opened",request:{id:"async",kind:"question",turnId:"turn-1",responseMode:"message",
    questions:[{id:"choice",prompt:"Pick one",options:[{id:"one",label:"One"},{id:"two",label:"Two"}]}]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  await expect(card).toBeVisible();
  await expect(composer(page)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowDown");
  await expect(composer(page)).toBeFocused();
  await expect(card.getByRole("radio",{name:"One"})).not.toBeChecked();
  await expect(card.getByRole("radio",{name:"Two"})).not.toBeChecked();
  expect(daemon.calls.filter(call=>call.method==="session.respond")).toHaveLength(0);
});

test("Claude streams replies in the normal color and fades late commentary on completion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Claude");
  await composer(page).fill("Inspect");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();

  const normal = await page.locator(".agent-window").evaluate(el => getComputedStyle(el).color);
  const comment = { turnId: "turn-1", itemId: "comment" };
  await daemon.emit({ type: "message.delta", ...comment, delta: "Checking options." });
  const commentary = page.getByRole("article", { name: "Assistant" }).filter({ hasText: "Checking options." });
  await expect(commentary.locator(".agent-markdown")).toHaveCSS("color", normal);
  await commentary.evaluate(el => {
    el.addEventListener("transitionend", event => {
      if (event instanceof TransitionEvent && event.propertyName === "color") el.setAttribute("data-faded", "");
    });
  });
  await daemon.emit({ type: "message.assistant", ...comment, phase: "commentary", startSequence: 3,
    startedAt: startAt, text: "Checking options." });
  await expect(commentary).toHaveAttribute("data-faded", "");
  await expect(commentary.locator(".agent-markdown")).not.toHaveCSS("color", normal);

  const answer = { turnId: "turn-1", itemId: "answer" };
  await daemon.emit({ type: "message.delta", ...answer, delta: "Ready when" });
  await expect(page.getByText("Ready when", { exact: true })).toHaveCSS("color", normal);
  await daemon.emit({ type: "message.assistant", ...answer, phase: "final", startSequence: 5,
    startedAt: startAt, text: "Ready when you are." });
  await expect(page.getByText("Ready when you are.", { exact: true })).toHaveCSS("color", normal);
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
  await expect(card.getByRole("group",{name:"Question navigation"})).toHaveCount(0);
  await expect(page.getByRole("article",{name:"Assistant"})).toHaveCount(1);
  await expect(commentary).toHaveCount(0);
  const finalAnswer=page.getByRole("article",{name:"Assistant"});
  await expect(finalAnswer).not.toHaveCSS("color",muted);
  await expect(finalAnswer.locator(".agent-work-icon")).toHaveCount(0);
  await expect(page.getByRole("button",{name:/^Worked for /})).toBeVisible();
  await page.reload();
  await expect(card).toBeVisible();
  // Discovery can refresh the composer between pointer down and pointer up.
  await card.getByText("Blue",{exact:true}).hover();
  await page.mouse.down();
  try {
    await daemon.discoverHost({ id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb", name: "Laptop",
      version: PROTOCOL_VERSION, homeDirectory: "/home/user", online: true });
    await expect(page.getByRole("button", { name: "Host: Desktop" })).toBeVisible();
  } finally { await page.mouse.up(); }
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

test("tool images are requested only inside the original activity output", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Inspect this image");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const file = { id: "b".repeat(64), name: "Tool result 1.png", mimeType: "image/png", size: 68 };
  await daemon.emit({ type: "tool.updated", turnId: "turn-1", itemId: "read", category: "read", name: "Read",
    status: "completed", paths: ["preview.png"], attachments: [file] });
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "completed", startedAt: startAt });
  await page.reload();
  const fold = page.locator('[data-chat-row="work:turn-1"] button');
  await fold.click();
  const read = page.locator('[data-chat-row="activity:turn-1:read"]');
  await expect(read).toContainText("Read preview.png");
  expect(daemon.calls.filter(call => call.method === "attachment.url")).toHaveLength(0);
  await read.getByText("Output", { exact: true }).click();
  const image = page.getByRole("img", { name: file.name });
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await fold.click();
  await expect(image).toHaveCount(0);
});

test("generated image, native diff and highlighted fenced code render from durable items",async({page})=>{
  const daemon=await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Show output");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"image",category:"image",name:"Image",status:"running"});
  const fold=page.locator('[data-chat-row="work:turn-1"] button');
  const activity=page.locator('[data-chat-row="activity:turn-1:image"]');
  await expect(fold).toContainText("Generating image");
  await expect(activity).toHaveCount(0);
  await fold.click();
  await expect(activity).toContainText("Generating image");
  await fold.click();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"image",category:"image",name:"Image",status:"completed",attachments:[{id:"b".repeat(64),name:"Generated image",mimeType:"image/png",size:68}]});
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"edit",category:"edit",name:"Edit",status:"completed",paths:["app.ts"],fileChanges:[{path:"app.ts",operation:"update",diff:"-old\n+new"}]});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"code",startSequence:6,startedAt:startAt,text:"```js\nconst value = 42;\n```"});
  await daemon.emit({type:"session.status",turnId:"turn-1",status:"idle",outcome:"completed",startedAt:startAt});
  const image=page.getByRole("img",{name:"Generated image"});
  await expect(image).toBeVisible();
  await expect.poll(()=>image.evaluate((element:HTMLImageElement)=>element.naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator(".agent-code code span[style*=color]").filter({ hasText: /^const$/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".agent-code")).toHaveCSS("border-radius","8px");
  await page.getByRole("button",{name:/^Worked for /}).click();
  await expect(activity).toContainText("Generated image");
  await expect(image).toBeVisible();
  await expect(image).toHaveCount(1);
  await page.getByText("Changed app.ts",{exact:true}).click();
  await expect(page.locator(".agent-diff [data-diff=add]")).toContainText("+new");
  await page.reload();
  await expect(image).toBeVisible();
  await expect(page.locator(".agent-code code span[style*=color]").filter({ hasText: /^const$/ })).toBeVisible({ timeout: 15_000 });
});


test("a retried response keeps the abandoned attempt in activity through reload", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Review the project");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const first = { turnId: "turn-1", itemId: "first", phase: "final" } as const;
  await daemon.emit({ type: "message.delta", ...first, delta: "Original attempt" });
  const original = page.getByText("Original attempt", {exact: true});
  await expect(original).toBeVisible();
  await daemon.emit({ type: "message.assistant", ...first, startSequence: 5, startedAt: startAt,
    text: "Original attempt", interrupted: true, superseded: true });
  await expect(original).toHaveCount(0);
  await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "next", phase: "final", delta: "Replacement" });
  await expect(page.getByText("Replacement", {exact: true})).toBeVisible();
  await expect(original).toHaveCount(0);
  await daemon.emit({ type: "message.assistant", turnId: "turn-1", itemId: "next", phase: "final",
    startSequence: 7, startedAt: startAt, text: "Replacement answer" });
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "completed", startedAt: startAt });
  await page.reload();
  await expect(page.getByText("Replacement answer")).toBeVisible();
  await expect(original).toHaveCount(0);
  await page.locator('[data-chat-row="work:turn-1"] button').click();
  await expect(original).toBeVisible();
  await expect(page.getByRole("status", { name: "Earlier response attempt" })).toBeVisible();

  await daemon.emit({ type: "message.assistant", turnId: "turn-2", itemId: "unfinished", phase: "final",
    startSequence: 9, startedAt: startAt, text: "Keep this interruption visible", interrupted: true });
  await daemon.emit({ type: "session.status", turnId: "turn-2", status: "idle", outcome: "interrupted" });
  await expect(page.getByText("Keep this interruption visible")).toBeVisible();
  await expect(page.getByRole("status", { name: "Response incomplete" })).toBeVisible();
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
  await expect(transcript.getByText("The layout looks good.", { exact: true })).toBeVisible();
  await approval.getByRole("button",{name:"Approve once"}).click();
  const resolution=transcript.locator('[data-chat-row="request:approve-test"]');
  await expect(resolution).toContainText("Approved once");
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
  const pendingOrder=expected.filter(id=>id!=="assistant:turn-1:next");
  expect((await order()).slice(-pendingOrder.length)).toEqual(pendingOrder);
  await expect(resolution).toContainText("Approved once");
  await field.press("Enter");
  await expect(question).toHaveCount(0);
  expect((await order()).slice(-expected.length)).toEqual(expected);
  await page.reload();
  await fold.click();
  expect((await order()).slice(-expected.length)).toEqual(expected);
  await expect(transcript.locator('[data-chat-row="assistant:turn-1:next"]')).toContainText("Check the README");
});

test("window intake handles clipboard images and drag/drop without swallowing ordinary text", async ({page}) => {
  const daemon = await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  const message = composer(page);
  await message.fill("Existing text");
  await message.evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([137,80,78,71])],"clipboard.png",{type:"image/png"}));
    const event = new Event("paste",{bubbles:true,cancelable:true});
    Object.defineProperty(event,"clipboardData",{value:transfer});
    element.dispatchEvent(event);
  });
  await expect(page.getByRole("button",{name:"Remove clipboard.png"})).toBeVisible();
  await expect(message).toHaveValue("Existing text");
  await page.locator(".agent-window").evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([137,80,78,71])],"drop.png"));
    const event = new Event("dragover",{bubbles:true,cancelable:true});
    Object.defineProperty(event,"dataTransfer",{value:transfer});
    element.dispatchEvent(event);
  });
  await expect(page.getByText("Drop files to attach")).toBeVisible();
  const drop = page.locator(".window-file-drop");
  await expect(drop).toHaveCSS("border-radius", "7px");
  await expect(drop).toHaveCSS("border-top-width", "2px");
  expect(await drop.boundingBox()).toEqual(await page.locator(".window-host").boundingBox());
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/drop.png`});
  await page.locator(".agent-window").evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([137,80,78,71])],"drop.png"));
    const event = new Event("drop",{bubbles:true,cancelable:true});
    Object.defineProperty(event,"dataTransfer",{value:transfer});
    element.dispatchEvent(event);
  });
  await expect(page.getByRole("button",{name:"Remove drop.png"})).toBeVisible();
  await expect(page.getByText("Drop files to attach")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button",{name:"Remove clipboard.png"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Remove drop.png"})).toBeVisible();
  expect(daemon.calls.filter(c=>c.method==="attachment.upload")).toHaveLength(2);
  await page.getByRole("button",{name:"Remove drop.png"}).click();
  await expect(page.getByRole("button",{name:"Remove drop.png"})).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Remove clipboard.png"})).toBeVisible();
});

test("queue restore preserves text-only drafts and native steer promotion stays in the active turn", async ({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Start work");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await composer(page).fill("Follow up with the summary");
  await page.getByRole("button",{name:"Queue follow-up"}).click();
  const queue=page.getByRole("region",{name:"Queued follow-ups"});
  await expect(queue).toBeVisible();
  await expect(queue.getByRole("button",{name:"Return to composer"})).toBeEnabled();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/queue.png`});
    await page.setViewportSize({width:490,height:680});
    await page.waitForFunction(() => document.querySelector(".agent-window")!.getBoundingClientRect().right <= innerWidth + 1);
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/queue-compact.png`});
    await page.setViewportSize({width:1280,height:800});
  }
  await queue.getByRole("button",{name:"Return to composer"}).click();
  await expect(composer(page)).toHaveValue("Follow up with the summary");
  await expect(queue).toHaveCount(0);
  await page.getByRole("button",{name:"Queue follow-up"}).click();
  await queue.getByRole("button",{name:"Steer now"}).click();
  await expect(queue).toHaveCount(0);
  expect(daemon.calls.find(c=>c.method==="session.queue.withdraw")).toBeTruthy();
  expect(daemon.calls.find(c=>c.method==="session.queue.steer")?.params.expectedTurnId).toBe("turn-1");
});

test("a failed question dismissal cannot send deferred answers when attachment support arrives", async ({ page }) => {
  const ready = Promise.withResolvers<void>();
  const options = { parity: true, rejectDismiss: true, claudeDetailsReady: undefined as Promise<void> | undefined };
  const daemon = await agentDaemon(page, options);
  await page.goto("/");
  await selectProvider(page, "Claude");
  await composer(page).fill("Ask a question");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await daemon.emit({ type: "request.opened", request: { id: "question", turnId: "turn-1", kind: "question", responseMode: "message",
    questions: [{ id: "note", prompt: "Add a note" }] } });
  const card = page.getByRole("region", { name: "Agent questions" });
  await card.getByRole("button", { name: "Attach to answers" }).click();
  await expect(card.getByRole("button", { name: "Remove diagram.png from answers" })).toBeVisible();
  await card.getByRole("textbox").fill("private answer");
  options.claudeDetailsReady = ready.promise;
  try {
    await page.reload();
    await expect(card.getByRole("textbox")).toHaveValue("private answer");
    await card.getByRole("textbox").press("Enter");
    await expect(card.getByText("Checking attachment support…")).toBeVisible();
    await card.getByRole("button", { name: "Dismiss" }).click();
    await expect(card.getByText("Dismiss failed")).toBeVisible();
  } finally { ready.resolve(); }
  await expect(page.getByRole("button", { name: /^Model: Sonnet/ })).toBeVisible();
  await expect(card.getByText("Checking attachment support…")).toHaveCount(0);
  await expect(card.getByRole("textbox")).toHaveValue("private answer");
  expect(daemon.calls.filter(c => c.method === "session.respond").map(c => c.params.response)).toEqual([{ cancel: true }]);
});

test("asynchronous question drafts and answer attachments survive reload, rich previews remain selectable",async({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Ask me two questions");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"request.opened",request:{id:"draft-questions",turnId:"turn-1",kind:"question",responseMode:"message",
    questions:[{id:"choice",prompt:"Choose **a design**",allowOther:true,options:[
      {id:"simple",label:"Simple layout",description:"Use existing design tokens.",preview:"Toolbar\n  Model · Context · Send"},
      {id:"dense",label:"Dense layout",description:"More controls per row."}]},
      {id:"detail",prompt:"Any additional details?"}]}});
  const card=page.getByRole("region",{name:"Agent questions"});
  await expect(card.locator("strong")).toHaveText("a design");
  await card.getByRole("button",{name:"Attach to answers"}).click();
  await expect(card.getByRole("button",{name:"Remove diagram.png from answers"})).toBeVisible();
  await expect(card.locator(".agent-attachment-thumb img")).toBeVisible();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/question.png`});
    await page.setViewportSize({width:490,height:680});
    await page.waitForFunction(() => document.querySelector(".agent-window")!.getBoundingClientRect().right <= innerWidth + 1);
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/question-compact.png`});
    await page.setViewportSize({width:1280,height:800});
  }
  await card.getByText("Simple layout",{exact:true}).click();
  await card.getByRole("textbox",{name:"Any additional details?"}).fill("Keep it compact");
  await page.reload();
  await expect(card.getByRole("textbox",{name:"Any additional details?"})).toHaveValue("Keep it compact");
  await expect(card.getByRole("button",{name:"Remove diagram.png from answers"})).toBeVisible();
  await card.getByRole("textbox",{name:"Any additional details?"}).press("Enter");
  await expect(card).toHaveCount(0);
  expect(daemon.calls.find(c=>c.method==="session.respond")?.params.response).toMatchObject({answers:{choice:["simple"],detail:["Keep it compact"]},attachments:[{name:"diagram.png"}]});
});

for (const loginId of ["Claude", "Codex"]) test(`${loginId} Connections loads on demand during setup and chat, and context survives reconnect`, async ({ page }) => {
  const daemon = await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, loginId);
  const meter = page.getByRole("progressbar", { name: "Context window utilization" });
  const mcp = page.getByRole("button", { name: /^Connections$/ });
  const popup = page.getByRole("dialog", { name: "Connections" });
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute("aria-valuetext", "Not yet reported");
  await mcp.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Connections");
  await mcp.click();
  await expect(popup).toContainText("Direct MCP · Sign-in required");
  expect(daemon.calls.some(call => call.method === "session.create")).toBe(false);
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(mcp).toBeFocused();
  await composer(page).fill("Hello");
  await sendButton(page).click();
  await expect.poll(() => daemon.calls.filter(call => call.method === "session.telemetry.watch" && call.params.enabled).length).toBe(1);
  const context = { used: 43000, max: 100000, model: loginId === "Claude" ? "sonnet" : "codex-test" };
  await daemon.telemetry({ context: { status: "ready", value: context } });
  await expect(meter).toHaveText("");
  await expect(meter.locator("circle[pathLength]")).toHaveAttribute("stroke-dashoffset", "57");
  await expect(meter).toHaveAttribute("aria-valuenow", "43");
  await meter.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toHaveText("43,000 / 100,000");
  await expect(tip.locator("code")).toHaveCSS("font-family", /mono/i);
  await mcp.click();
  await expect(popup).toContainText("Codex Apps · Available");
  await expect(popup).toContainText("Direct MCP · Sign-in required");
  await expect(popup.getByRole("button", {name: "Sign in"})).toBeEnabled();
  expect(daemon.calls.filter(call => call.method === "connections.read")).toHaveLength(2);
  await daemon.disconnect();
  await expect(popup).toBeVisible();
  await expect(meter).toBeVisible();
  await expect.poll(() => daemon.calls.filter(call => call.method === "session.telemetry.watch" && call.params.enabled).length).toBe(2);
  await expect(meter).toHaveAttribute("aria-valuenow", "43");
  await expect(mcp).toBeVisible();
  await page.reload();
  await expect(meter).toHaveAttribute("aria-valuenow", "43");
  await expect(mcp).toBeVisible();
});

test("provider options, context meter, model quotas, MCP and rate-limit recovery render from shared capability state",async({page})=>{
  const daemon=await agentDaemon(page,{parity:true,advanced:true,telemetry:{revision:1,context:{status:"ready",value:{used:43200,max:100000}}}});
  await page.goto("/");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.getByRole("button",{name:/^Model:/}).click();
    await page.getByRole("menuitemradio",{name:"Sonnet",exact:true}).waitFor();
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/models.png`});
    await page.getByRole("menuitemradio",{name:"Sonnet",exact:true}).click();
    await page.getByRole("menuitemradio",{name:"High",exact:true}).waitFor();
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/effort.png`});
    await page.getByRole("menuitemradio",{name:"High",exact:true}).click();
    await page.getByRole("button",{name:/^Permissions:/}).click();
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/permissions.png`});
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:/^Speed:/}).click();
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/speed.png`});
    await page.keyboard.press("Escape");
  } else await selectProvider(page,"Claude","High");
  await page.getByRole("button", {name:"Ultracode", pressed:false}).click();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/options.png`});
  await page.getByRole("button", {name:"Plan mode", pressed:false}).hover();
  await expect(page.getByRole("tooltip")).toHaveText("Plan mode: Off");
  await page.getByRole("button", {name:"Ultracode", pressed:true}).hover();
  await expect(page.getByRole("tooltip")).toHaveText("Ultracode: On");
  await page.setViewportSize({width:490,height:680});
  await expect.poll(() => page.locator(".agent-window").evaluate(node => node.clientWidth)).toBeLessThanOrEqual(350);
  const toolbar = page.locator(".agent-context");
  await expect.poll(() => toolbar.evaluate(node => {
    const buttons = Array.from(node.querySelectorAll(":scope > button"), button => button.getBoundingClientRect());
    return Math.max(...buttons.map(rect => rect.top)) < Math.min(...buttons.map(rect => rect.bottom));
  })).toBe(true);
  await page.setViewportSize({width:1280,height:800});
  await composer(page).fill("Review component layout");
  await sendButton(page).click();
  await expect(page.getByRole("progressbar",{name:"Context window utilization"})).toBeVisible();
  await expect(page.getByRole("progressbar",{name:"Context window utilization"})).toHaveAttribute("aria-valuenow","43");
  await daemon.usage("claude",[{...sessionQuota,used:14},{...weeklyQuota,used:29},
    {...weeklyQuota,used:58,resetsAt:"2026-12-14T00:00:00Z",bucket:{id:"model:opus",name:"Opus"}},
    {...sessionQuota,used:17,bucket:{id:"model:opus",name:"Opus"}},
    {...weeklyQuota,used:15,bucket:{id:"model:sonnet",name:"Sonnet"}}]);
  const quota=page.getByRole("region",{name:"Claude Code",exact:true});
  await quota.locator(".provider-icon").hover();
  const limits=page.getByRole("group",{name:"Claude Code usage"});
  await expect(limits.locator("section").filter({hasText:"Opus"})).toContainText(/Weekly58%Resets/);
  await expect(limits).toContainText("Sonnet");
  const resets = limits.getByRole("region", { name: "Usage Resets" });
  await expect(resets).toContainText("No usage resets available.");
  const gaps = await limits.locator(".provider-limit + .provider-limit").evaluateAll(rows =>
    rows.map(row => row.getBoundingClientRect().top - row.previousElementSibling!.getBoundingClientRect().bottom));
  expect(gaps).toHaveLength(2);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
  expect((await limits.boundingBox())!.y).toBeGreaterThanOrEqual((await page.getByRole("banner").boundingBox())!.height);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/quotas.png`});
  await page.keyboard.press("Escape");
  await expect(limits).toHaveCount(0);
  expect(daemon.calls.some(call => call.method === "session.interrupt")).toBe(false);
  const mcp=page.getByRole("button",{name:/Connections/});
  await mcp.click();
  const popup=page.getByRole("dialog",{name:"Connections"});
  await expect(popup).toContainText("Sign-in required");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/mcp.png`});
  await popup.getByRole("button",{name:"Sign in"}).click();
  await expect.poll(()=>daemon.openedLinks).toContain("https://example.test/sign-in");
  // Disabling the focused action during sign-in can leave focus on the body.
  await popup.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(mcp).toBeFocused();
  expect(daemon.calls.some(call => call.method === "session.interrupt")).toBe(false);
  await daemon.emit({type:"session.status",status:"idle",outcome:"failed",turnId:"turn-1",errorCode:"rate_limit",error:"Usage limit reached"});
  await expect(page.getByRole("button",{name:"Retry",exact:true})).toBeVisible();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/recovery.png`});
    await page.setViewportSize({width:680,height:720});
    await page.waitForFunction(() => document.querySelector(".agent-window")!.getBoundingClientRect().right <= innerWidth + 1);
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/compact.png`});
    await page.setViewportSize({width:490,height:680});
    await page.waitForFunction(() => document.querySelector(".agent-window")!.getBoundingClientRect().right <= innerWidth + 1);
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/runtime-narrow.png`});
  }
});


test("background work remains visible after foreground completion, reconnects, and settles in original history", async ({page}) => {
  const daemon = await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Review the layout");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  const startedAt = new Date(Date.now()-12000).toISOString();
  const subagent = { id:"subagent-one", kind:"subagent" as const, title:"Review design consistency", status:"running" as const,
    startedAt, canStop:true as const, progress:"Checking the shared components", originTurnId:"turn-1" };
  const command = { id:"cmd-one", kind:"command" as const, title:"Background command", status:"running" as const,
    startedAt, canStop:true as const, command:"pnpm test", originTurnId:"turn-1" };
  await daemon.emit({type:"background.updated",turnId:"turn-1",work:subagent});
  await daemon.emit({type:"background.updated",turnId:"turn-1",work:command});
  await daemon.emit({type:"message.assistant",itemId:"response",turnId:"turn-1",startSequence:5,startedAt,text:"The review is still running."});
  await daemon.emit({type:"session.status",status:"idle",outcome:"completed",turnId:"turn-1",startedAt});
  const trigger = page.getByRole("button",{name:"1 Agent"});
  const terminals = page.getByRole("button", { name: "1 Terminal" });
  await expect(trigger).toHaveText("1 Agent");
  await expect(terminals.locator(".lucide-chevron-down")).toBeVisible();
  await expect(trigger.locator(".lucide-bot")).toBeVisible();
  await expect(page.getByRole("button",{name:"1 Terminal"}).locator(".lucide-terminal")).toBeVisible();
  await expect(trigger).toBeVisible();
  await expect(sendButton(page)).toBeVisible();
  await page.reload();
  await expect(trigger).toBeVisible();
  await page.setViewportSize({ width: 340, height: 700 });
  await expect(trigger).toHaveText("1", { useInnerText: true });
  await expect(terminals).toHaveText("1", { useInnerText: true });
  await expect(trigger.locator(".lucide-bot")).toBeVisible();
  await expect(terminals.locator(".lucide-terminal")).toBeVisible();
  await expect(terminals.locator(".lucide-chevron-down")).toBeHidden();
  const fits = await trigger.locator("..").evaluate(row => row.scrollWidth <= row.clientWidth);
  expect(fits).toBe(true);
  await trigger.click();
  const agents = page.getByRole("dialog",{name:"Agents"});
  await expect(agents).toContainText("Review design consistency");
  await expect(agents).not.toContainText("pnpm test");
  const pane = (await page.locator(".dv-groupview").boundingBox())!;
  const menu = (await agents.boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(pane.x);
  expect(menu.x + menu.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
  await page.keyboard.press("Escape");
  await terminals.click();
  const popup = page.getByRole("dialog",{name:"Terminals"});
  await expect(popup).toContainText("pnpm test");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/background.png`});
  await popup.getByRole("button",{name:"Stop Background command"}).click();
  await expect.poll(()=>daemon.calls.find(c=>c.method==="session.background.stop")?.params.workId).toBe("cmd-one");
  await daemon.emit({type:"background.updated",turnId:"turn-1",work:{...command,status:"interrupted",canStop:undefined,endedAt:new Date().toISOString()}});
  await expect(page.getByRole("button",{name:"1 Agent"})).toBeVisible();
  await expect(popup).toHaveCount(0);
  await daemon.emit({type:"background.updated",turnId:"turn-1",work:{...subagent,status:"completed",canStop:undefined,progress:"Review finished",endedAt:new Date().toISOString()}});
  await expect(page.getByRole("button",{name:/^\d+ (Agents?|Terminals?)$/})).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(popup).toHaveCount(0);
  await page.locator('[data-chat-row="work:turn-1"] button').click();
  const row = page.locator('[data-chat-row="background:subagent-one"]');
  await expect(row).toContainText("Completed");
  await expect(row).toContainText("Review finished");
  await expect(page.locator('[data-chat-row="background:cmd-one"]')).toContainText("Stopped");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/background-history.png`});
});

test("closed Mermaid fences render diagrams and preserve their source", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Diagram");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toBeVisible();
  const delta = (delta: string) => daemon.emit({type:"message.delta", turnId:"turn-1", itemId:"diagram", delta});
  const source = "flowchart LR\nA[Start] --> B[Done]";
  await delta("~~~~mermaid\n" + source);
  const block = page.locator(".agent-code").first();
  await expect(block.locator("pre")).toHaveText(source);
  await expect(page.getByRole("img", {name:"Mermaid diagram"})).toHaveCount(0);
  await delta("\n~~~~");
  const diagram = block.getByRole("img", {name:"Mermaid diagram"});
  await expect.poll(() => diagram.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", {
    configurable:true, value: async (text: string) => { document.body.dataset.copied = text; },
  }));
  await block.getByRole("button", {name:"Copy code"}).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", source);
  await delta("\n\n```mermaid\ninvalid diagram\n```\n\n```text\nordinary code\n```");
  await expect(page.locator(".agent-code pre").nth(1)).toHaveText("invalid diagram");
  await expect(page.locator(".agent-code pre").last()).toHaveText("ordinary code");
  await expect(page.getByRole("img", {name:"Mermaid diagram"})).toHaveCount(1);
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", {
    configurable:true, value: async () => { throw new Error("Clipboard unavailable"); },
  }));
  await block.getByRole("button", {name:"Code copied"}).click();
  await expect(block.locator("pre")).toBeInViewport();
  expect((await page.evaluate(() => window.getSelection()?.toString()))?.trimEnd()).toBe(source);
});

test("a Mermaid diagram loading above the reader preserves the anchor and reserves space on remount", async ({page}) => {
  const daemon = await agentDaemon(page);
  const pending = Promise.withResolvers<void>();
  await page.route(/\/renderMermaid\.ts(?:\?|$)/, async route => { await pending.promise; await route.continue(); });
  await page.goto("/");
  await composer(page).fill("Show a diagram");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const text = "```mermaid\nsequenceDiagram\nAlice->>Bob: Hello\nBob-->>Alice: Hello\n```";
  await daemon.emit({type:"message.assistant", itemId:"diagram", turnId:"turn-1", startSequence:5, startedAt:startAt, text});
  for (let i=0; i<72; i++) await daemon.emit({type:"message.user", turnId:"later-"+i, text:"Later "+i});
  const list = page.getByRole("region", {name:"Conversation"});
  const anchor = list.locator('[data-transcript-key="user:later-3"]');
  const img = page.getByRole("img", {name:"Mermaid diagram"});
  try {
    await list.evaluate(el => { el.scrollTop = el.clientHeight - el.scrollHeight + 200; });
    await expect(anchor).toBeInViewport();
    await anchor.evaluate(row => {
      const list = row.closest(".agent-transcript")!;
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    });
    const y = await anchor.evaluate(row => row.getBoundingClientRect().top);
    pending.resolve();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await expect.poll(() => anchor.evaluate(row => row.getBoundingClientRect().top)).toBeCloseTo(y, 0);
  } finally { pending.resolve(); }
  await list.evaluate(el => { el.scrollTop = 0; });
  await expect(img).toHaveCount(0);
  await page.setViewportSize({width:480, height:680});
  const resume = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      if (this.src.startsWith("blob:")) await gate.promise;
      return decode.call(this);
    };
    return gate.resolve;
  });
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  const reserved = page.locator(".agent-mermaid img");
  await expect(reserved).toBeAttached();
  const height = (await reserved.boundingBox())!.height;
  expect(height).toBeGreaterThan(30);
  await resume.evaluate(resolve => resolve());
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  expect(Math.abs((await img.boundingBox())!.height - height)).toBeLessThan(1);
});

test("a restored transcript first shows the measured HTML and Mermaid layout", async ({page}) => {
  const daemon = await agentDaemon(page);
  let pauseShell = false;
  const shell = Promise.withResolvers<void>();
  await page.route("**/html-preview", async route => {
    if (pauseShell) await shell.promise;
    await route.fulfill({contentType:"text/html", headers:{"Content-Security-Policy":htmlPreviewPolicy}, body:htmlPreviewPage});
  });
  await page.goto("/");
  await composer(page).fill("Show both");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"rich", startSequence:4, startedAt:startAt,
    text:'<div style="height:126px">Widget</div>\n\n```mermaid\nflowchart LR\nA --> B\n```'});
  await expect(page.getByRole("img", {name:"Mermaid diagram"})).toBeVisible();
  pauseShell = true;
  // Module loading can outlast the reveal deadline on a cold runner.
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T01:00:00Z"));
  await page.reload({waitUntil:"commit"});
  const lane = page.locator(".agent-transcript-messages");
  try {
    await expect.poll(async () => {
      await page.clock.runFor(32);
      return lane.locator("iframe").count();
    }, { intervals: [250], timeout: 15_000 }).toBe(1);
    await expect(lane).toHaveCSS("visibility", "hidden");
  } finally {
    shell.resolve();
    await page.clock.resume();
  }
  await expect(lane).toBeVisible();
  await expect(lane.locator(".agent-html-widget")).toHaveCSS("height","126px");
  await expect(lane.getByRole("img", {name:"Mermaid diagram"})).toBeVisible();
});

test("assistant math renders in streaming Markdown alongside HTML, code and prices", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage,
  }));
  await page.setViewportSize({width: 620, height: 640});
  await page.goto("/");
  await composer(page).fill("Show the equations");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name: "You"})).toBeVisible();
  const delta = (text: string) => daemon.emit({type: "message.delta", turnId: "turn-1", itemId: "equations", delta: text});
  const prose = page.locator(".agent-markdown");
  await delta("Value: $2x+\\frac{1}{");
  await expect(prose).toHaveText("Value:");
  await delta("2}$\n\n");
  await expect(prose.locator("math mfrac")).toHaveCount(1);
  await delta("Prices are $5 and $10. **Result**: $x_1$ and \\(x_2\\).\n\n\\[\n\\frac{");
  await expect(prose.locator("math")).toHaveCount(3);
  await expect(prose.locator("strong")).toHaveText("Result");
  await expect(prose).toContainText("Prices are $5 and $10.");
  await expect(prose.locator("p").last()).not.toContainText("\\frac{");
  const wide = Array(50).fill("x^2").join("+");
  await delta("1}{2}\n\\]\n\n$$\n" + wide + "\n$$\n\n" +
    "`$inline$`\n\n~~~math\n\\[literal\\]\n~~~\n\n" +
    "An HTML label: <small>$literal$</small>.\n\n<math><mfrac><mi>a</mi><mi>b</mi></mfrac></math>\n\n" +
    "A final inequality $x<y + z$");
  await expect(prose.locator("math")).toHaveCount(6);
  await expect(prose.locator("math annotation").last()).toHaveText("x<y + z");
  await expect(prose.locator("math[display=block] mfrac")).toHaveCount(1);
  await expect(prose.locator("small")).toHaveText("$literal$");
  await expect(prose.locator("p code")).toHaveText("$inline$");
  await expect(prose.locator("pre code")).toContainText("\\[literal\\]");
  await expect(page.frameLocator('iframe[aria-label="HTML output"]').locator("math mfrac")).toBeVisible();
  const largeFormula = prose.locator(".agent-math-display").last();
  expect(await largeFormula.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await prose.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("streaming HTML hides an unfinished tag until the browser can render it", async ({page}) => {
  const daemon = await agentDaemon(page);
  const markdown = Promise.withResolvers<void>();
  await page.route(/\/AssistantMarkdown\.tsx(?:\?|$)/, async route => {
    await markdown.promise;
    await route.continue();
  });
  await page.route("**/html-preview", route => route.fulfill({
    contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage,
  }));
  await page.goto("/");
  await composer(page).fill("Show lava mode");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const delta = (text:string) => daemon.emit({type:"message.delta", turnId:"turn-1", itemId:"lava", delta:text});
  const prose = page.locator(".agent-markdown");
  const before = "Before. 2 < 3.";
  try {
    await delta(before + ' <span title="hot > cold" style="font-si');
    await expect(page.locator("[data-incomplete-body]").first()).toBeAttached();
    await expect(page.locator(".agent-transcript")).not.toContainText("font-si");
  } finally {
    markdown.resolve();
  }
  await expect(prose).toHaveText(before);
  await delta('ze:27px;">Lava mode 🌋');
  const lava = page.frameLocator('iframe[aria-label="HTML output"]').getByText("Lava mode 🌋");
  await expect(lava).toHaveCSS("font-size", "27px");
  await delta('</span>\n\n`<span` and 2 < 3.\n\n~~~txt\n<span style="color:');
  await expect(prose.locator("p code")).toHaveText("<span");
  await expect(prose.locator("pre code")).toContainText('<span style="color:');
  await delta('\n~~~\n\nFinal <unfinished');
  await expect(prose.locator("p").last()).toHaveText("Final");
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"lava", startSequence:5, startedAt:startAt,
    text:"Final <unfinished"});
  await expect(prose).toHaveText("Final <unfinished");
});

test("adjacent HTML streams with styling before its sibling script activates once at a Markdown boundary", async ({page}) => {
  const daemon = await agentDaemon(page);
  const shell = Promise.withResolvers<void>();
  await page.route("**/html-preview", async route => {
    await shell.promise;
    await route.fulfill({contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage});
  });
  await page.goto("/");
  await composer(page).fill("Show a counter");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const delta = (text:string) => daemon.emit({type:"message.delta",turnId:"turn-1",itemId:"widget",delta:text});
  await delta('Before\n\n<div id="counter"><button id="plus" style="font-size:32px">Count</button>');
  const preview = page.locator('iframe[aria-label="HTML output"]');
  try {
    await expect(preview).toBeAttached();
    await expect(preview).toHaveCSS("visibility", "hidden");
  } finally {
    shell.resolve();
  }
  const frame = page.frameLocator('iframe[aria-label="HTML output"]');
  const button = frame.locator("#plus");
  await expect(button).toBeVisible();
  await expect(button).toHaveCSS("font-size", "32px");
  await delta('<output>Waiting for JavaScript...</output></div>\n\n<sty');
  await expect(frame.locator("output")).toHaveText("Waiting for JavaScript...");
  await delta('le>output{font-weight:700}</style>\n\n<script>');
  await expect(frame.locator("output")).toHaveCSS("font-weight", "700");
  await delta('let count=0;document.querySelector("#plus").onclick=e=>e.target.textContent=++count;document.querySelector("output").textContent="Ready";</script>');
  await expect(frame.locator("html")).toHaveJSProperty("inert",true);
  await expect(frame.locator("output")).toHaveText("Waiting for JavaScript...");
  await delta("\n\n**After**");
  await expect(page.getByText("After", {exact:true})).toBeVisible();
  await expect(frame.locator("output")).toHaveText("Ready");
  await button.click();
  await delta(" and more prose.");
  await expect(frame.getByRole("button",{name:"1"})).toBeVisible();
  const settings = await page.context().newPage();
  await settings.goto("/settings.html#appearance");
  await settings.getByText("Ember", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-unimux-theme", "Ember");
  await expect(frame.locator("output")).toHaveCSS("color", await preview.evaluate(el => getComputedStyle(el).color));
  await expect(frame.getByRole("button", { name: "1", exact: true })).toBeVisible();
  await settings.close();
  await page.getByRole("button", {name:"New tab in Agent pane"}).click();
  const firstTab = page.getByRole("tab").first();
  const paint = await firstTab.evaluateHandle(tab => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[aria-label="HTML output"]')!;
    return {result: new Promise<string>(resolve => {
      const sample = () => {
        if (tab.getAttribute("aria-selected") === "true") resolve(getComputedStyle(frame).visibility);
        else requestAnimationFrame(sample);
      };
      // Register before the press so the sample includes the first transition frame.
      tab.addEventListener("pointerdown", () => requestAnimationFrame(sample), {once:true});
    })};
  });
  await firstTab.click();
  expect(await paint.evaluate(value => value.result)).toBe("visible");
  await frame.getByRole("button", {name:"1", exact:true}).click();
  await expect(frame.getByRole("button", {name:"2", exact:true})).toBeVisible();
});

test("HTML links use the external opener and preserve in-document interactions", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage,
  }));
  await page.goto("/");
  await composer(page).fill("Show links");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const href = "https://example.test/article#part";
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"links", startSequence:5, startedAt:startAt,
    text:`<div class="widget"><a href="#section">Jump</a><p id="section">Section</p>
      <a href="${href}" onclick="event.preventDefault(); this.textContent='Handled'">Custom action</a>
      <a href="${href}" id="delegated">Delegated action</a>
      <script>window.addEventListener("click", e => {
        if (e.target.id === "delegated") { e.preventDefault(); e.target.textContent = "Cancelled"; }
      });</script>
      <button onclick="location.reload()">Reload widget</button>
      <span onclick="event.stopPropagation()"><a href="${href}" target="_self"><strong>Visit article</strong></a></span></div>`});
  const frame = page.frameLocator('iframe[aria-label="HTML output"]');
  await frame.getByRole("link", {name:"Jump"}).click();
  await expect(frame.locator(":target")).toHaveText("Section");
  await frame.getByRole("link", {name:"Custom action"}).click();
  await expect(frame.getByRole("link", {name:"Handled"})).toBeVisible();
  await frame.getByRole("link", {name:"Delegated action"}).click();
  await expect(frame.getByRole("link", {name:"Cancelled"})).toBeVisible();
  const link = frame.getByRole("link", {name:"Visit article"});
  await link.locator("strong").click();
  await link.click({button:"middle"});
  await link.press("Enter");
  await expect.poll(() => daemon.openedLinks).toEqual([href, href, href]);
  await expect(link).toBeVisible();
  const reload = page.waitForRequest(request => request.url().endsWith("/html-preview"));
  await frame.getByRole("button", {name:"Reload widget"}).click();
  await reload;
  await expect(frame.getByRole("link", {name:"Custom action"})).toBeVisible();
  await link.click();
  await expect.poll(() => daemon.openedLinks.length).toBe(4);
});

test("pressing inside a widget activates its pane and preserves input focus", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({contentType:"text/html", headers:{"Content-Security-Policy":htmlPreviewPolicy}, body:htmlPreviewPage}));
  await page.goto("/");
  await composer(page).fill("Show a field");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"widget",startSequence:5,startedAt:startAt,
    text:'<div><input placeholder="Widget field"></div>'});
  const field = page.frameLocator('iframe[aria-label="HTML output"]').getByPlaceholder("Widget field");
  await expect(field).toBeVisible();
  await page.getByRole("tab").first().click({button:"right"});
  await page.getByRole("menuitem", {name:"Split right"}).click();
  const panes = page.locator(".agent-window");
  await panes.last().getByRole("textbox", {name:"Message"}).click();
  await expect(panes.last()).toHaveAttribute("data-active", "true");
  await field.click();
  await expect(panes.first()).toHaveAttribute("data-active", "true");
  await page.keyboard.type("hello");
  await expect(field).toHaveValue("hello");
});

test("widgets forward unclaimed typing and paste to the active draft", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({contentType:"text/html", headers:{"Content-Security-Policy":htmlPreviewPolicy}, body:htmlPreviewPage}));
  await page.goto("/");
  const draft = composer(page);
  await draft.fill("Show a game");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"widget",startSequence:5,startedAt:startAt,
    text:`<div><p>Game board</p><output>Ready</output><script>
      window.addEventListener("keydown", e => {
        if (e.key === "a" || e.key === "d") {
          e.preventDefault();
          document.querySelector("output").textContent = e.key;
        }
      });
    </script></div>`});
  await draft.fill("existing ");
  const frame = page.frameLocator('iframe[aria-label="HTML output"]');
  const board = frame.getByText("Game board");
  await board.click();
  await page.keyboard.type("ad");
  await expect(frame.locator("output")).toHaveText("d");
  await page.keyboard.press("ArrowUp");
  await expect(draft).not.toBeFocused();
  await page.keyboard.type("hello");
  await expect(draft).toHaveValue("existing hello");
  await expect(draft).toBeFocused();

  await board.click();
  // Supply deterministic text to a browser-generated paste without writing to the system clipboard.
  await board.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", " pasted\ntext");
    Object.defineProperty(ClipboardEvent.prototype, "clipboardData", { get: () => data });
    window.addEventListener("paste", event => event.preventDefault(), {once:true});
  });
  const paste = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta+v" : "Control+v");
  await page.keyboard.press(paste);
  await page.keyboard.press(paste);
  await expect(draft).toHaveValue("existing hello pasted\ntext");
  await expect(draft).toBeFocused();
});

test("HTML videos show a paused preview and preserve authored posters and seeks", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType: "text/html", headers: {"Content-Security-Policy": htmlPreviewPolicy}, body: htmlPreviewPage,
  }));
  const src = "data:video/webm;base64," + previewVideo.toString("base64");
  await page.route("**/fixture-media/cover.png", route => route.fulfill({contentType:"image/png", body:previewImage}));
  await page.goto("/");
  await composer(page).fill("Show the videos");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"videos", startSequence:5, startedAt:startAt,
    text:`<div><video id="plain" controls preload="metadata"><source src="${src}" type="video/webm"></video>
      <video id="poster" controls preload="metadata" poster="cover.png" src="${src}"></video>
      <video id="scripted" controls preload="metadata" src="${src}" onloadedmetadata="this.currentTime=0.5"></video></div>`});
  const frame = page.frameLocator('iframe[aria-label="HTML output"]');
  const plain = frame.locator("#plain");
  await expect.poll(() => plain.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  await expect(plain).toHaveJSProperty("currentTime", 0.1);
  await expect(plain).toHaveJSProperty("paused", true);
  await expect(frame.locator("#scripted")).toHaveJSProperty("currentTime", 0.5);
  await expect(frame.locator("#poster")).toHaveJSProperty("videoWidth", 320);
  await expect(frame.locator("#poster")).toHaveJSProperty("currentTime", 0);
});

test("streaming widgets refresh their media without changing an open viewer", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType:"text/html", headers:{"Content-Security-Policy":htmlPreviewPolicy}, body:htmlPreviewPage,
  }));
  await page.route("**/fixture-media/*.png", route => route.fulfill({contentType:"image/png", body:previewImage}));
  await page.goto("/");
  await composer(page).fill("Show live output");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const delta = (delta:string) => daemon.emit({type:"message.delta",turnId:"turn-1",itemId:"widget",delta});
  await delta('![Before](first.png)\n\n<div style="display:flex"><img width="100" alt="One" src="one.png">');
  const frame = page.frameLocator('iframe[aria-label="HTML output"]');
  await expect(frame.locator("html")).toHaveJSProperty("inert", true);
  const one = frame.getByAltText("One");
  await expect(one).toHaveJSProperty("naturalWidth", 320);
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  const box = (await one.boundingBox())!;
  await page.mouse.click(box.x + 8, box.y + 8);
  await expect(viewer).toContainText("2 / 2");
  await delta('<img width="100" alt="Two" src="two.png"></div>\n\nComplete.');
  await expect(frame.locator("html")).toHaveJSProperty("inert", false);
  await expect(frame.getByAltText("Two")).toHaveJSProperty("naturalWidth", 320);
  await expect(viewer).toContainText("2 / 2");
  await page.keyboard.press("Escape");
  await frame.getByAltText("Two").click();
  await expect(viewer).toContainText("3 / 3");
  await page.keyboard.press("Escape");
  await one.evaluate(img => img.setAttribute("data-unimux-viewer", "off"));
  await frame.getByAltText("Two").click();
  await expect(viewer).toContainText("2 / 2");
});

test("HTML media joins Markdown and attachments in order with explicit opt-outs and live changes", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/html-preview", route => route.fulfill({
    contentType:"text/html", headers:{"Content-Security-Policy":htmlPreviewPolicy}, body:htmlPreviewPage,
  }));
  await page.route("**/fixture-media/*.png", route => route.fulfill({contentType:"image/png", body:previewImage}));
  await page.goto("/");
  await composer(page).fill("Show a gallery");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  const png = "data:image/png;base64," + previewImage.toString("base64");
  const text = `![First](first.png)

<div style="display:flex">
  <a href="https://example.test"><img width="80" alt="Linked" src="local.png" onclick="event.preventDefault()"></a>
  <div data-unimux-viewer="off"><img width="80" alt="Custom" src="local.png" onclick="this.alt='Clicked'"></div>
  <img data-unimux-viewer="off" width="80" alt="Off" src="local.png">
  <button onclick="const image = new Image(80); image.alt='Dynamic'; image.src='${png}'; this.after(image)">Add</button>
</div>

![Middle](middle.png)

<div style="display:flex"><video controls width="200" src="data:video/webm;base64,${previewVideo.toString("base64")}"></video>
<img alt="Generated" width="80" id="generated"><script>
const bytes = Uint8Array.from(atob('${previewImage.toString("base64")}'), c => c.charCodeAt(0));
document.querySelector("#generated").src = URL.createObjectURL(new Blob([bytes], {type:"image/png"}));
</script></div>`;
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"widget", startSequence:5, startedAt:startAt,
    text, attachments:[{ id:"a".repeat(64), name:"Attachment.png", size:previewImage.length, mimeType:"image/png" }]});
  const widgets = page.locator(".agent-html-widget");
  await expect(widgets).toHaveCount(2);
  const first = widgets.first().locator("iframe").contentFrame();
  const second = widgets.last().locator("iframe").contentFrame();
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  await expect(second.locator("#generated")).toHaveJSProperty("naturalWidth",320);
  await expect(second.locator("video")).toHaveJSProperty("videoWidth",320);
  await expect(page.getByRole("img", {name:"Attachment.png"})).toBeVisible();
  await first.getByAltText("Custom").click();
  await expect(first.getByAltText("Clicked")).toBeVisible();
  await first.getByAltText("Off").click();
  await expect(viewer).toHaveCount(0);
  await first.getByRole("button", {name:"Add"}).click();
  await first.getByAltText("Dynamic").click();
  await expect(viewer).toContainText("3 / 7");
  await expect(viewer.getByAltText("Dynamic")).toHaveJSProperty("naturalWidth",320);
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByAltText("Middle")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(viewer.locator("video")).toHaveJSProperty("videoWidth",320);
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByAltText("Generated")).toHaveJSProperty("naturalWidth",320);
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByAltText("Attachment.png")).toBeVisible();
  await page.keyboard.press("Escape");
  await first.getByAltText("Dynamic").evaluate(el => el.remove());
  await first.getByAltText("Linked").click();
  await expect(viewer).toContainText("2 / 6");
  await expect(viewer.getByAltText("Linked")).toHaveJSProperty("naturalWidth",320);
  expect(daemon.openedLinks).toEqual([]);
  await page.keyboard.press("Escape");
  await second.locator("video").evaluate((v: HTMLVideoElement) => { v.currentTime = 0.4; });
  await widgets.last().getByRole("button", {name:"Expand video"}).click();
  await expect(viewer).toContainText("4 / 6");
  await expect(viewer.locator("video")).toHaveJSProperty("currentTime",0.4);
  await page.keyboard.press("Escape");
  await second.getByAltText("Generated").click();
  await expect(viewer).toContainText("5 / 6");
  await expect(viewer.getByAltText("Generated")).toHaveJSProperty("naturalWidth",320);
  await page.keyboard.press("Escape");
  await page.getByAltText("First").click();
  await expect(viewer).toContainText("1 / 6");
});

test("native images use the webview decoder and offer the original when decoding fails", async ({page}) => {
  const daemon = await agentDaemon(page, { fileBase: "http://127.0.0.1:1420/fixture-media/" });
  await page.route("**/fixture-media/icon.svg", route => route.fulfill({contentType:"image/svg+xml",
    body:'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><circle r="10"/></svg>'}));
  await page.route("**/fixture-media/scan.heic", route => route.fulfill({contentType:"image/heic", body:"undecodable"}));
  await page.goto("/");
  await composer(page).fill("Show the results");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"tool.updated", turnId:"turn-1", itemId:"images", category:"image", name:"Images",
    status:"completed", attachments:[
      {id:"a".repeat(64), name:"icon.svg", mimeType:"image/svg+xml", size:90},
      {id:"b".repeat(64), name:"scan.heic", mimeType:"image/heic", size:11},
    ]});
  await expect(page.getByRole("link", {name:"Download scan.heic"})).toHaveAttribute("href", /scan\.heic\?download$/);
  await page.getByRole("img", {name:"icon.svg"}).click();
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  await expect(viewer.getByRole("img")).toHaveJSProperty("naturalWidth", 64);
  await expect(viewer).toContainText("1 / 1");
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});

test("media downloads use the file service name and keep the viewer open", async ({page}) => {
  // Browser downloads can bypass Playwright routing. Use a second origin like the daemon.
  const files = createServer((request, response) => {
    response.setHeader("Content-Type", "image/png");
    if (request.url === "/local.png?download")
      response.setHeader("Content-Disposition", "attachment; filename=original.png");
    response.end(previewImage);
  });
  await new Promise<void>(resolve => files.listen(0, "127.0.0.1", resolve));
  try {
    const address = files.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const daemon = await agentDaemon(page, { fileBase: `http://127.0.0.1:${address.port}/` });
    await page.goto("/");
    await composer(page).fill("Download a file");
    await sendButton(page).click();
    await expect(page.getByRole("article", {name:"You"})).toBeVisible();
    await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"local", startSequence:5, startedAt:startAt,
      text:"![Local](local.png)"});
    await page.getByAltText("Local").click();
    const viewer = page.getByRole("dialog", {name:"Media viewer"});
    const saved = page.waitForEvent("download");
    await viewer.getByRole("button", {name:"Download"}).click();
    const download = await saved;
    expect(download.suggestedFilename()).toBe("original.png");
    expect(readFileSync(await download.path())).toEqual(previewImage);
    await expect(viewer).toBeVisible();
  } finally { files.close(); }
});

test("viewer arrows navigate videos during playback and pointer expansion preserves composer focus", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Show clips");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"clips", startSequence:5, startedAt:startAt,
    text:"Clips", attachments:["a", "b", "c"].map(name => ({
      id:name.repeat(64), name:name + ".webm", mimeType:"video/webm", size:previewVideo.length,
    }))});
  const expand = page.getByRole("button", {name:"Expand video"}).nth(1);
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  const video = viewer.locator("video");
  await composer(page).focus();
  await expand.click();
  await expect(video).toHaveAccessibleName("b.webm");
  await expect(video).toHaveJSProperty("videoWidth", 320);
  await video.evaluate((el: HTMLVideoElement) => { el.loop = true; });
  await video.click();
  await expect(video).toHaveJSProperty("paused", false);
  await expect(viewer.locator(".media-stage")).toBeFocused();
  const playing = await video.elementHandle();
  await page.keyboard.press("ArrowRight");
  await expect(video).toHaveAccessibleName("c.webm");
  expect(await playing!.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  await page.keyboard.press("Tab");
  await expect(viewer.getByRole("button", {name:"Download"})).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(video).toHaveAccessibleName("b.webm");
  await page.keyboard.press("Space");
  await expect(video).toHaveJSProperty("paused", false);
  await page.keyboard.press("Space");
  await expect(video).toHaveJSProperty("paused", true);
  // WebKit can blur the stage without focusing another element during a native seek.
  await viewer.locator(".media-stage").blur();
  await page.keyboard.press("ArrowLeft");
  await expect(video).toHaveAccessibleName("a.webm");
  await page.keyboard.press("Escape");
  await expect(composer(page)).toBeFocused();
  await expand.focus();
  await page.keyboard.press("Enter");
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(expand).toBeFocused();
});

test("viewer chevrons stay centered in their controls and mirror each other on resize", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("**/fixture-media/*.png", route => route.fulfill({contentType:"image/png", body:previewImage}));
  await page.goto("/");
  await composer(page).fill("View images");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"gallery", startSequence:5, startedAt:startAt,
    text:"![First](first.png)\n\n![Second](second.png)"});
  await page.getByRole("img", {name:"Second"}).click();
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  const arrows = viewer.locator(".media-previous, .media-next");
  await expect(arrows).toHaveCount(2);
  for (const viewport of [{width:1280,height:800}, {width:785,height:577}, {width:640,height:480}]) {
    await page.setViewportSize(viewport);
    const centers = await arrows.evaluateAll(controls => controls.map(control => {
      const box = control.getBoundingClientRect();
      const glyph = control.querySelector("svg")!.getBoundingClientRect();
      return {x: box.x + box.width / 2, y: box.y + box.height / 2,
        insetX: glyph.x - box.x, insetY: glyph.y - box.y,
        right: box.right - glyph.right, bottom: box.bottom - glyph.bottom};
    }));
    for (const center of centers) {
      expect(center.y).toBe(viewport.height / 2);
      expect(center.insetX).toBe(center.right);
      expect(center.insetY).toBe(center.bottom);
      expect(Number.isInteger(center.insetX)).toBe(true);
      expect(Number.isInteger(center.insetY)).toBe(true);
    }
    expect(centers[0]!.x + centers[1]!.x).toBe(viewport.width);
  }
});

test("the media viewer keeps one message in order, restores focus and survives virtual row removal", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.route("https://example.test/picture.png", route => route.fulfill({contentType:"image/png", body:previewImage}));
  await page.route("**/fixture-media/clip", route => route.fulfill({contentType:"video/webm", body:previewVideo}));
  await page.goto("/");
  await composer(page).fill("Tall message\n".repeat(260));
  await sendButton(page).click();
  const list = page.getByRole("region", {name:"Conversation"});
  await expect(list.getByRole("article", {name:"You"})).toBeAttached();
  const picture = "https://example.test/picture.png";
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"other", startSequence:5, startedAt:startAt,
    text:`![Other](${picture})`});
  await daemon.emit({type:"message.assistant", turnId:"turn-1", itemId:"gallery", startSequence:6, startedAt:startAt,
    text:`[![First](${picture})](https://example.test)\n\n![Video](clip)\n\n~~~mermaid\nflowchart LR\nA --> B\n~~~\n\n![Last](${picture})`});
  const first = list.getByRole("img", {name:"First"});
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  await expect(list.locator("video")).toHaveJSProperty("videoWidth", 320);
  await expect(list.getByRole("img", {name:"Mermaid diagram"})).toBeVisible();
  await composer(page).focus();
  await first.click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await first.focus();
  const offset = await list.evaluate(el => el.scrollTop);
  await page.keyboard.press("Enter");
  await expect(viewer).toContainText("1 / 4");
  expect(await viewer.boundingBox()).toEqual({ x:0, y:0, ...page.viewportSize() });
  expect(daemon.openedLinks).toEqual([]);
  await viewer.getByRole("button", {name:"Open in browser"}).click();
  await expect.poll(() => daemon.openedLinks).toEqual([picture]);
  const enlarged = viewer.getByRole("img");
  await expect(enlarged).toHaveJSProperty("naturalWidth", 320);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR)
    await page.screenshot({scale:"css", path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/viewer.png`});
  const original = (await enlarged.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(original.width).toBeCloseTo(viewport.width * 0.8, 1);
  expect(original.height).toBeLessThanOrEqual(viewport.height * 0.8);
  const zoomOut = viewer.getByRole("button", {name:"Zoom out"});
  await zoomOut.click();
  expect((await enlarged.boundingBox())!.width).toBeLessThan(original.width);
  await page.mouse.move(270, 230);
  await page.mouse.wheel(0, 1200);
  await expect(zoomOut).toBeDisabled();
  const smallest = (await enlarged.boundingBox())!;
  expect(smallest.width).toBeCloseTo(viewport.width * 0.2, 1);
  expect(smallest.x + smallest.width / 2).toBeCloseTo(viewport.width / 2, 1);
  expect(smallest.y + smallest.height / 2).toBeCloseTo(viewport.height / 2, 1);
  await viewer.getByRole("button", {name:"Fit image"}).click();
  expect(await enlarged.boundingBox()).toEqual(original);
  await viewer.getByRole("button", {name:"Zoom in"}).click();
  expect((await enlarged.boundingBox())!.width).toBeGreaterThan(original.width);
  await page.mouse.move(630, 400);
  await page.mouse.down();
  await page.mouse.move(670, 420);
  await page.mouse.up();
  expect((await enlarged.boundingBox())!.x).toBeGreaterThan(original.x - original.width * 0.25);
  await enlarged.dblclick();
  expect(await enlarged.boundingBox()).toEqual(original);
  await page.keyboard.press("ArrowRight");
  const video = viewer.locator("video");
  await expect(video).toHaveJSProperty("videoWidth", 320);
  await expect(video).toHaveJSProperty("controls", true);
  const videoBox = (await video.boundingBox())!;
  expect(videoBox.width).toBeCloseTo(viewport.width * 0.8, 1);
  expect(videoBox.height).toBeLessThanOrEqual(viewport.height * 0.8);
  expect(videoBox.x + videoBox.width / 2).toBeCloseTo(viewport.width / 2, 1);
  expect(videoBox.y + videoBox.height / 2).toBeCloseTo(viewport.height / 2, 1);
  const handle = await video.elementHandle();
  await video.evaluate((el: HTMLVideoElement) => el.play());
  await viewer.getByRole("button", {name:"Next media"}).click();
  await expect(viewer.getByRole("img", {name:"Mermaid diagram"})).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByRole("img", {name:"Last"})).toBeVisible();
  expect(await handle!.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  await expect(viewer.getByRole("button", {name:"Next media"})).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(first).toBeFocused();
  expect(await list.evaluate(el => el.scrollTop)).toBe(offset);

  await list.getByRole("button", {name:"Expand video"}).click();
  await expect(viewer).toContainText("2 / 4");
  await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(first).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => viewer.locator("img").evaluate((el:HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.getByRole("img", {name:"First"})).toBeVisible();
  await page.mouse.click(14, 4);
  await expect(viewer).toHaveCount(0);
});

test("Markdown renders local media and automatically loads external HTTPS images inline",async({page})=>{
  const daemon=await agentDaemon(page);
  await page.route("https://example.test/picture.png",route=>route.fulfill({contentType:"image/png",body:previewImage}));
  await page.goto("/");
  await composer(page).fill("Show images and a video");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await page.route("**/fixture-media/screen.jpg",route=>route.fulfill({contentType:"image/png",body:previewImage}));
  await page.route("**/fixture-media/clip",route=>route.fulfill({contentType:"video/webm",body:previewVideo}));
  await page.route("**/fixture-media/broken.png", route => route.fulfill({contentType:"image/png", body:"invalid"}));
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"rich",startSequence:5,startedAt:startAt,text:
    "![Local illustration](/tmp/screen.jpg)\n\n[Open full resolution](/tmp/screen.jpg)\n\n![Generated clip](clip)\n\n[Open clip](clip)\n\n![Report](report.bin)\n\n![Broken](broken.png)\n\n![External illustration](https://example.test/picture.png)\n\n[Open original](https://example.test/picture.png)"});
  const local=page.getByRole("img",{name:"Local illustration"});
  await expect(local).toHaveCount(1);
  await expect.poll(()=>local.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(320);
  const full = page.getByRole("link",{name:"Open full resolution"});
  await expect(full).toHaveAttribute("href", "/tmp/screen.jpg");
  const screenRequests = () => daemon.calls.filter(call => call.method === "session.file.url" && call.params.source === "/tmp/screen.jpg").length;
  expect(screenRequests()).toBe(1);
  await full.click();
  await expect.poll(() => daemon.openedLinks.at(-1)).toBe("http://127.0.0.1:1420/fixture-media/screen.jpg");
  expect(screenRequests()).toBe(2);
  await expect(page.getByRole("link",{name:"Open clip"})).toHaveAttribute("href", /clip$/);
  const clip=page.locator("video[aria-label='Generated clip']");
  await expect(clip).toHaveCount(1);
  await expect.poll(()=>clip.evaluate((el:HTMLVideoElement)=>el.videoWidth)).toBe(320);
  await expect(clip).toHaveJSProperty("controls",true);
  const openFile = page.getByRole("link",{name:"Open file"});
  await expect(openFile).toHaveCount(2);
  await expect(openFile.first()).toHaveAttribute("href", /report\.bin$/);
  await expect(openFile.last()).toHaveAttribute("href", /broken\.png$/);
  const external=page.getByRole("img",{name:"External illustration"});
  await external.scrollIntoViewIfNeeded();
  await expect(external).toHaveJSProperty("naturalWidth",320);
  await expect(page.getByRole("link",{name:"Open original"})).toHaveAttribute("href","https://example.test/picture.png");
  if(process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/media.png`});
    await page.setViewportSize({width:490,height:680});
    await external.scrollIntoViewIfNeeded();
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/media-compact.png`});
  }
  await composer(page).focus();
  for (let i=0; i<72; i++) await daemon.emit({type:"message.user", turnId:"media-"+i, text:"Follow-up "+i});
  const scroll = page.getByRole("region", {name:"Conversation"});
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await expect(external).toHaveCount(0);
  await scroll.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(external).toHaveJSProperty("naturalWidth",320);
  await page.reload();
  await expect(scroll).toBeVisible();
  await scroll.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  await expect(page.getByRole("img",{name:"Local illustration"})).toBeVisible();
});

test("playing audio stays mounted when its transcript row leaves the viewport", async ({page}) => {
  const daemon = await agentDaemon(page);
  const pcm = Buffer.alloc(8000, 128);
  const header = Buffer.from("524946460000000057415645666d74201000000001000100401f0000401f0000010008006461746100000000", "hex");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.writeUInt32LE(pcm.length, 40);
  await page.route("**/fixture-media/sound.wav", route => route.fulfill({contentType:"audio/wav", body:Buffer.concat([header,pcm])}));
  await page.goto("/");
  await composer(page).fill("Play the recording");
  await sendButton(page).click();
  await expect(composer(page)).toHaveValue("");
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"recording",startSequence:5,startedAt:startAt,text:"![Recording](sound.wav)"});
  const audio = page.locator("audio");
  await audio.evaluate(async (el: HTMLAudioElement) => { el.muted = true; el.loop = true; await el.play(); });
  await composer(page).focus();
  for (let i=0; i<72; i++) await daemon.emit({type:"message.user",turnId:"audio-"+i,text:"Later "+i});
  await page.getByRole("region", {name:"Conversation"}).evaluate(el => { el.scrollTop = 0; });
  await expect(page.getByText("Later 71", {exact:true})).toBeInViewport();
  await expect(audio).not.toBeInViewport();
  await expect(audio).toHaveJSProperty("paused", false);
  await audio.evaluate((el: HTMLAudioElement) => el.pause());
  await expect(audio).toHaveCount(0);
});

test("an image loading above the reader preserves position during upward scrolling", async ({ page }) => {
  const pending = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page);
  await page.route("https://example.test/chart.png", async route => {
    await pending.promise;
    await route.fulfill({ contentType: "image/png", body: previewImage });
  });
  await page.goto("/");
  await composer(page).fill("Show the chart");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await daemon.emit({ type: "message.assistant", itemId: "chart", turnId: "turn-1", startSequence: 5,
    startedAt: startAt, text: "![Chart](https://example.test/chart.png)" });
  const list = page.getByRole("region", { name: "Conversation" });
  for (let i = 0; i < 32; i++) {
    await daemon.emit({ type: "message.user", turnId: "later-" + i, text: "Later message " + i });
  }
  const anchor = list.locator('[data-transcript-key="user:later-3"]');
  try {
    await list.evaluate(el => { el.scrollTop = el.clientHeight - el.scrollHeight + 160; });
    await expect(anchor).toBeInViewport();
    const image = page.getByRole("img", { name: "Chart" });
    const y = await anchor.evaluate(async row => {
      const list = row.closest(".agent-transcript")!;
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top + 12;
      await new Promise(requestAnimationFrame);
      list.scrollTop -= 8;
      return row.getBoundingClientRect().top;
    });
    pending.resolve();
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
    await expect.poll(() => anchor.evaluate(row => row.getBoundingClientRect().top)).toBeCloseTo(y, 0);
  } finally {
    pending.resolve();
  }
});

test("a remounted Markdown image reserves its height at the current table-cell width", async ({ page }) => {
  const options: { fileReady?: Promise<void> } = {};
  const daemon = await agentDaemon(page, options);
  await page.route("**/fixture-media/chart.png", route => route.fulfill({ contentType: "image/png", body: previewImage }));
  await page.goto("/");
  await composer(page).fill("Show the charts");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  await daemon.emit({ type: "message.assistant", itemId: "charts", turnId: "turn-1", startSequence: 5,
    startedAt: startAt, text: "| First | Second |\n|---|---|\n| ![First chart](chart.png) | ![Second chart](chart.png) |" });
  const image = page.getByRole("img", { name: "First chart" });
  const frame = page.getByRole("cell").first().locator(".agent-image");
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
  const wide = (await frame.boundingBox())!;

  for (let i = 0; i < 72; i++) {
    await daemon.emit({ type: "message.user", turnId: "later-" + i, text: "Later message " + i });
  }
  const scroll = page.getByRole("region", { name: "Conversation" });
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await expect(frame).toHaveCount(0);
  await page.setViewportSize({ width: 480, height: 680 });
  await expect.poll(() => scroll.evaluate(el => el.clientWidth)).toBeLessThan(480);
  const pending = Promise.withResolvers<void>();
  options.fileReady = pending.promise;
  await scroll.evaluate(el => { el.scrollTop = -el.scrollHeight; });
  try {
    await expect(frame).toBeVisible();
    const reserved = (await frame.boundingBox())!;
    expect(reserved.width).toBeLessThan(wide.width);
    expect(reserved.height).toBeGreaterThan(30);
    pending.resolve();
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
    expect(Math.abs((await frame.boundingBox())!.height - reserved.height)).toBeLessThan(1);
  } finally {
    pending.resolve();
  }
});

test("large activity bodies are only read when the folded work becomes visible",async({page})=>{
  const daemon=await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Run a long command");
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await daemon.emit({type:"tool.updated",turnId:"turn-1",itemId:"long",category:"command",name:"Command",status:"completed",detail:"echo fixture"});
  await daemon.emit({type:"message.assistant",turnId:"turn-1",itemId:"answer",startSequence:5,startedAt:startAt,text:"Finished the command."});
  await daemon.emit({ type: "session.status", turnId: "turn-1", status: "idle", outcome: "completed", startedAt: startAt });
  const work=page.getByRole("button",{name:/^Worked for /});
  await expect(work).toBeVisible();
  await daemon.emit({type:"conversation.item",item:{type:"tool.updated",sessionId:"session",sequence:3,at:startAt,revision:999,id:"activity:turn-1:long",turnId:"turn-1",itemId:"long",category:"command",name:"Command",status:"completed",deferred:true}});
  expect(daemon.calls.filter(c=>c.method==="session.item.read")).toHaveLength(0);
  await work.click();
  const output=page.getByText("Output",{exact:true});
  await expect(output).toBeVisible();
  await output.click();
  await expect(page.locator(".agent-work-block").last()).toHaveText(deferredOutput);
  expect(daemon.calls.filter(c=>c.method==="session.item.read").length).toBeGreaterThan(1);
});

test("arbitrary file drops use compact durable sent-message cards above the original text",async({page})=>{
  const daemon=await agentDaemon(page,{parity:true});
  await page.goto("/");
  await selectProvider(page,"Codex");
  await composer(page).fill("Review these files.");
  await page.locator(".agent-window").evaluate((element,video)=>{
    const transfer=new DataTransfer();
    transfer.items.add(new File(["fixture"],"notes.txt",{type:"text/plain"}));
    transfer.items.add(new File(["%PDF-1.7 fixture"],"manual.pdf",{type:"application/pdf"}));
    transfer.items.add(new File([Uint8Array.from(atob(video),c=>c.charCodeAt(0))],"recording.webm",{type:"video/webm"}));
    transfer.items.add(new File(["custom"],"project.customext"));
    transfer.items.add(new File([],"empty.txt",{type:"text/plain"}));
    const event=new Event("drop",{bubbles:true,cancelable:true});
    Object.defineProperty(event,"dataTransfer",{value:transfer});
    element.dispatchEvent(event);
  },previewVideo.toString("base64"));
  await expect(page.getByRole("button",{name:"Remove empty.txt"})).toBeVisible();
  await page.getByRole("button",{name:"Attach files"}).click();
  await expect(page.getByRole("button",{name:"Remove diagram.png"})).toBeVisible();
  await page.getByRole("button",{name:"Remove diagram.png"}).scrollIntoViewIfNeeded();
  await expect(page.locator(".agent-attachment-thumb img")).toBeVisible();
  await expect.poll(()=>page.locator(".agent-attachment-thumb video").evaluate((video:HTMLVideoElement)=>video.videoWidth)).toBe(320);
  if(process.env.UNIMUX_VISUAL_AUDIT_DIR) await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/arbitrary-composer.png`});
  await sendButton(page).click();
  const sent=page.getByRole("article",{name:"You"});
  await expect(sent.locator(".agent-message-attachments .agent-attachment")).toHaveCount(6);
  await expect(sent.locator(".agent-image")).toHaveCount(0);
  await expect(sent.locator(".agent-message-content > p")).toHaveText("Review these files.");
  await expect(sent.getByRole("button",{name:/Remove/})).toHaveCount(0);
  await expect(sent.locator(".agent-attachment-thumb img")).toBeVisible();
  await expect(sent.locator(".agent-attachment-thumb video")).toBeVisible();
  await sent.locator(".agent-attachment-thumb img").click();
  const viewer = page.getByRole("dialog", {name:"Media viewer"});
  await expect(viewer).toContainText("2 / 2");
  await viewer.getByRole("button", {name:"Previous media"}).click();
  await expect(viewer.locator("video")).toHaveJSProperty("videoWidth", 320);
  await viewer.getByRole("button", {name:"Close viewer"}).click();
  expect(await sent.locator(".agent-message-content").evaluate(el=>el.firstElementChild?.classList.contains("agent-message-attachments"))).toBe(true);
  expect(await sent.locator(".agent-message-content").evaluate(el=>{
    const text=el.querySelector("p")!.getBoundingClientRect();
    const thumbnail=el.querySelector(".agent-attachment-thumb")!.getBoundingClientRect();
    return Math.abs(thumbnail.left-text.left);
  })).toBeLessThanOrEqual(1);
  expect(daemon.calls.find(c=>c.method==="session.send")?.params).toMatchObject({text:"Review these files.",attachments:[
    {name:"notes.txt",mimeType:"text/plain"},{name:"manual.pdf",mimeType:"application/pdf"},
    {name:"recording.webm",mimeType:"video/webm"},{name:"project.customext",mimeType:"application/octet-stream"},
    {name:"empty.txt",size:0},{name:"diagram.png",mimeType:"image/png"}
  ]});
  // Only actual image/video attachments request inline media URLs.
  expect(daemon.calls.filter(c=>c.method==="attachment.url").every(c=>["image/png","video/webm"].includes((c.params.file as Attachment).mimeType))).toBe(true);
  await page.reload();
  await expect(sent.locator(".agent-message-attachments .agent-attachment")).toHaveCount(6);
  const previews = sent.locator(".agent-attachment-thumb");
  await expect(previews.locator("video")).toHaveJSProperty("videoWidth", 320, { timeout: 15_000 });
  await expect(previews.locator("img")).toHaveJSProperty("naturalWidth", 320, { timeout: 15_000 });
  await expect(previews.locator("img")).toBeVisible();
  if(process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/sent-attachments.png`});
    await page.setViewportSize({width:490,height:680});
    await page.waitForFunction(()=>document.querySelector(".agent-message--user")!.getBoundingClientRect().right <= innerWidth);
    await page.screenshot({scale:"css",path:`${process.env.UNIMUX_VISUAL_AUDIT_DIR}/sent-attachments-compact.png`});
  }
});

test("long live assistant text keeps its visible prefix while successive ranges arrive", async ({ page }) => {
  const prefix = "word ".repeat(3000) + "inline boundary";
  let text = prefix + " first extension ".repeat(200);
  const finalText = "corrected " + prefix + " authoritative ending ".repeat(200);
  let gate = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, {
    itemFields: { text: finalText },
    streamingPage: async offset => {
      await gate.promise;
      return { text: text.slice(offset, offset + 4096), length: text.length };
    },
  });
  await page.goto("/");
  await composer(page).fill("Stream a long response");
  await sendButton(page).click();
  await expect(page.getByRole("article", { name: "You" })).toBeVisible();
  const sessionId = String(daemon.calls.find(call => call.method === "session.send")!.params.sessionId);
  const row = page.getByRole("article", { name: "Assistant" });
  const base = { type: "message.assistant" as const, sessionId, id: "assistant:turn-1:answer", itemId: "answer",
    turnId: "turn-1", sequence: 4, startSequence: 4, startedAt: startAt, at: startAt, deferred: true as const };
  const metadata = (revision: number) => daemon.emit({ type: "conversation.item", item: {
    ...base, revision, text: prefix.slice(0, 2048), textLength: text.length, streaming: true,
  } });
  try {
    await daemon.emit({ type: "message.delta", turnId: "turn-1", itemId: "answer", delta: prefix });
    await expect(row).toContainText("inline boundary");
    await metadata(5);
    await expect.poll(() => daemon.calls.filter(call => call.method === "session.item.text").length).toBe(1);
    await metadata(6);
    await expect(row).toContainText("inline boundary");
    gate.resolve();
    await expect(row).toContainText("first extension");
    text += "more streamed text";
    await metadata(7);
    await expect(row).toContainText("more streamed text");
    gate = Promise.withResolvers<void>();
    text += " unread while offline";
    await metadata(8);
    const subscriptions = daemon.calls.filter(call => call.method === "session.subscribe").length;
    await daemon.disconnect();
    await expect(page.getByRole("status", {name:"Full content unavailable while disconnected."})).toBeVisible();
    await expect(row).toContainText("more streamed text");
    gate.resolve();
    await expect.poll(() => daemon.calls.filter(call => call.method === "session.subscribe").length).toBeGreaterThan(subscriptions);
    await expect(row).toContainText("unread while offline");
    const offsets = daemon.calls.filter(call => call.method === "session.item.text").map(call => Number(call.params.offset));
    expect(offsets[0]).toBe(prefix.length);
    expect(offsets.every((offset, index) => index === 0 || offset > offsets[index - 1]!)).toBe(true);
    gate = Promise.withResolvers<void>();
    text += " obsolete suffix";
    await metadata(9);
    await expect.poll(() => daemon.calls.filter(call => call.method === "session.item.text").length).toBeGreaterThan(offsets.length);
    await daemon.emit({ type: "conversation.item", item: { ...base, revision: 10, text: finalText.slice(0, 2048) } });
    gate.resolve();
    await expect(row).toHaveText(finalText.trim());
  } finally {
    gate.resolve();
  }
});

test("the Source Viewer offers a fallback for an undecodable image and recovers on a fresh read", async ({page}) => {
  const options = {sourceImage:Buffer.from("invalid image")};
  const daemon = await agentDaemon(page, options);
  await page.addInitScript(() => localStorage.setItem("unimux.workspaces.v3", JSON.stringify({
    shell: { activeId:"review", sidebarVisible:true, workspaces:[{id:"review", name:"Review"}] },
    boards: { review: { windows: { s: { kind:"source", version:1, state:{
      title:"Picture", target:{cwd:"/repo"}, path:"picture.png", sidebarOpen:false,
    } } } } },
  })));
  await page.goto("/");
  const viewer = page.locator(".source-viewer");
  const external = viewer.getByRole("button", { name:"Open externally" });
  await expect(external).toBeVisible();
  await expect(viewer.locator("img")).toHaveCount(0);
  await external.click();
  await expect.poll(() => daemon.calls.find(call => call.method === "git.external")?.params.path).toBe("picture.png");
  options.sourceImage = previewImage;
  await daemon.disconnect();
  await expect(viewer.getByAltText("picture.png")).toHaveJSProperty("naturalWidth", 320);
  await expect(external).toHaveCount(0);
});

test("the Source Viewer presents its tree and diff together and keeps them on tab return", async ({page}) => {
  const file = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, {sourceFileReady:file.promise});
  await page.addInitScript(() => localStorage.setItem("unimux.workspaces.v3", JSON.stringify({
    shell: { activeId:"review", sidebarVisible:true, workspaces:[{id:"review", name:"Review"}] },
    boards: { review: { windows: { s: { kind:"source", version:1, state:{
      title:"Changes", target:{cwd:"/repo", diff:{from:"index",to:"workingTree"}}, sidebarOpen:true,
    } } } } },
  })));
  await page.goto("/");
  const viewer = page.locator(".source-viewer");
  try {
    await expect.poll(() => daemon.calls.some(call => call.method === "git.file")).toBe(true);
    await expect(viewer.getByText("Loading…", {exact: true})).toHaveCount(0);
    await expect(viewer.locator("header")).toBeHidden();
  } finally { file.resolve(); }
  const line = viewer.locator("diffs-container").getByText("after", {exact:true});
  await expect(line.first()).toBeVisible();
  await expect(viewer.locator("header")).toContainText("1 file changed");
  await page.getByRole("button", {name:"New tab in Changes pane"}).click();
  await expect.poll(() => daemon.calls.some(call => call.method === "git.close")).toBe(true);
  await page.getByRole("tab", {name:"Changes",exact:true}).click();
  await expect(viewer.getByRole("status")).toHaveCount(0);
  await expect(line.first()).toBeVisible();
});

test("an open agent tab adopts its session title independently of the current turn", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  await composer(page).fill("Name this conversation");
  await sendButton(page).click();
  await expect(page.getByRole("article", {name:"You"})).toBeVisible();
  await daemon.emit({type:"session.title", title:"Transcript rendering"});
  await expect(page.getByRole("tab", {name:"Transcript rendering"})).toBeVisible();
  await daemon.emit({type:"session.title", title:"Workspace navigation"});
  await expect(page.getByRole("tab", {name:"Workspace navigation"})).toBeVisible();
  await expect(page.getByRole("article", {name:"You"})).toHaveCount(1);
});

test("composer and Settings model pickers share compact trigger and row styling", async ({ page }) => {
  await agentDaemon(page);
  async function pickerStyles(path: string, name: RegExp) {
    await page.goto(path);
    const trigger = page.getByRole("button", { name });
    await trigger.click();
    const button = await trigger.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.height, style.padding, style.gap, style.fontSize];
    });
    const row = await page.getByRole("menuitemradio").first().evaluate(el => {
      const style = getComputedStyle(el);
      return [style.height, style.padding, style.display, style.textAlign];
    });
    return { button, row };
  }
  const composer = await pickerStyles("/", /^Model:/);
  expect(await pickerStyles("/settings.html#agents", /^Claude Code title model$/)).toEqual(composer);
});

test("Agents waits for the catalog without flashing an empty result or starting login checks", async ({ page }) => {
  const list = Promise.withResolvers<void>();
  const daemon = await agentDaemon(page, { providerListReady: list.promise });
  await page.goto("/settings.html#agents");
  const section = page.getByRole("region", { name: "Session title model" });
  await expect(section).toBeVisible();
  await expect.poll(() => daemon.calls.some(call => call.method === "logins.list")).toBe(true);
  try {
    await expect(section.getByText("No providers selected.")).toHaveCount(0);
    await expect(section.getByRole("status")).toContainText("Loading");
  } finally { list.resolve(); }
  await expect(section.getByRole("button", { name: "Claude Code title model" })).toHaveText("haiku");
  const auth = () => daemon.calls.filter(call => call.method === "login.auth");
  expect(auth()).toHaveLength(0);
  await page.getByRole("button", { name: "Providers", exact: true }).click();
  const manage = page.getByRole("button", { name: "Manage Claude Code logins" });
  await expect(manage).toBeEnabled();
  expect(auth()).toHaveLength(0);
  await manage.click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeEnabled();
  expect(auth().map(call => call.params.loginId)).toEqual(["claude"]);
});

test("Agents settings isolates each provider’s title models and remembers the selection", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/settings.html#agents");
  const claude = page.getByRole("button", { name: "Claude Code title model" });
  const codex = page.getByRole("button", { name: "Codex title model" });
  await claude.click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["haiku", "sonnet"]);
  await page.getByRole("menuitemradio", { name: "sonnet" }).click();
  await expect(claude).toHaveText("sonnet");
  await codex.click();
  await expect(page.getByRole("menuitemradio")).toHaveText(["gpt-6-luna", "codex-test", "gpt-astra-6.3"]);
  await page.keyboard.type("63");
  await expect(page.getByRole("menuitemradio")).toHaveText(["gpt-astra-6.3"]);
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(claude).toHaveText("sonnet");
  await expect(codex).toHaveText("gpt-6-luna");
  await page.getByRole("button", { name: "Providers", exact: true }).click();
  await page.getByRole("checkbox", { name: "Codex" }).click();
  await expect(page.getByRole("checkbox", { name: "Codex" })).not.toBeChecked();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(claude).toBeVisible();
  await expect(codex).toHaveCount(0);
  expect(daemon.calls.filter(call => call.method === "session.configure")).toHaveLength(0);
});

test("title model load failures use the picker label and failed saves preserve the selection", async ({ page }) => {
  let rejectSave = true;
  await agentDaemon(page, { rejectTitleModel: (loginId, model) => loginId === "claude" || (!!model && rejectSave) });
  await page.goto("/settings.html#agents");
  const claude = page.getByRole("button", { name: "Claude Code title model" });
  const codex = page.getByRole("button", { name: "Codex title model" });
  await expect(claude).toHaveText("Unavailable");
  await expect(claude).toBeDisabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await codex.click();
  await page.getByRole("menuitemradio", { name: "codex-test" }).click();
  await expect(page.getByRole("alert")).toHaveText("Couldn’t save the title model.");
  await expect(codex).toHaveText("gpt-6-luna");
  rejectSave = false;
  await codex.click();
  await page.getByRole("menuitemradio", { name: "codex-test" }).click();
  await expect(codex).toHaveText("codex-test");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const scenario of histories) {
  const {name, size, width, pageSize, delayMs} = scenario;
  test(`cold transcript ${size} — ${name} keeps its reading position`, async ({page}, info) => {
    const daemon = await agentDaemon(page, {history:{pageSize, delayMs}});
    await page.setViewportSize({width, height:500});
    await page.goto("/");
    await composer(page).fill("first");
    await sendButton(page).click();
    await expect(page.getByRole("article",{name:"You"})).toBeVisible();
    await daemon.emit({type:"session.status", status:"idle", turnId:"turn-1", outcome:"completed"});
    daemon.seedEvents(conversation(scenario));
    await page.reload();
    const list = page.locator(".agent-transcript");
    await expect(list.locator("table").last()).toBeVisible();
    const distance = () => list.evaluate(el => Math.abs(el.scrollTop));
    await expect.poll(distance).toBeLessThanOrEqual(1);
    await composer(page).pressSequentially("abc def ".repeat(42));
    await composer(page).fill("wrapped\n".repeat(32));
    await page.waitForTimeout(120);
    const draft = await distance();
    await composer(page).press("Enter");
    await expect(composer(page)).toHaveValue("");
    await page.waitForTimeout(120);
    const sent = await distance();
    await composer(page).focus();
    for (let i=0;i<6;i++) await page.keyboard.down("ArrowUp");
    await page.keyboard.up("ArrowUp");
    await expect.poll(distance).toBe(sent + 240);
    await list.focus();
    for (let i=0;i<3;i++) await page.keyboard.press("ArrowDown");
    await expect.poll(distance).toBe(sent + 120);

    const stats = await list.evaluate(async (el, seed) => {
      const times:number[] = [], errors:number[] = [];
      let last = performance.now(), blank = 0, lost = 0, peak = 0, reachedFirst = false;
      const {top,bottom} = el.getBoundingClientRect();
      const visible = (row:HTMLElement) => {
        const r = row.getBoundingClientRect();
        return r.bottom > top && r.top < bottom;
      };
      // Measure content motion from immediately after each input, excluding the input itself.
      for (let i=0;i<140;i++) {
        seed = (Math.imul(seed,1664525)+1013904223)>>>0;
        const direction = i < 65 || i >= 105 ? -1 : 1;
        el.scrollTop += direction * (20 + seed % 450);
        const rows = [...el.querySelectorAll<HTMLElement>("[data-chat-row]")];
        peak = Math.max(peak,rows.length);
        const anchor = rows.find(visible);
        const y = anchor?.getBoundingClientRect().top;
        const now = await new Promise<number>(resolve=>requestAnimationFrame(resolve));
        times.push(now-last);
        last = now;
        const inView = [...el.querySelectorAll<HTMLElement>("[data-chat-row]")].filter(visible);
        if (!inView.length) blank++;
        if (i < 65 && inView.some(row => row.dataset.chatRow === "user:turn-1")) reachedFirst = true;
        if (!anchor || y===undefined || !anchor.isConnected) lost++;
        else errors.push(Math.abs(anchor.getBoundingClientRect().top-y));
      }
      function summarize(values:number[]) {
        values.sort((a,b)=>a-b);
        return [0.5,0.95,0.99,1].map(p=>values[Math.ceil(p*values.length)-1]);
      }
      return {blank,lost,peak,reachedFirst,drift:summarize(errors),ms:summarize(times)};
    }, size);
    const pages = daemon.calls.filter(call => call.method === "session.history").length;
    console.log(info.project.name, size, JSON.stringify({draft,sent,pages,...stats}));
    if (size <= 1000) expect(stats.reachedFirst).toBe(true);
    else expect(pages).toBeGreaterThan(1);
    expect({draft,sent,blank:stats.blank,lost:stats.lost}).toEqual({draft:0,sent:0,blank:0,lost:0});
    expect(stats.drift[3]).toBeLessThanOrEqual(1);
  });
}

test("model attachment formats override the login defaults and restore on switch", async ({ page }) => {
  await agentDaemon(page, { parity: true });
  await page.goto("/");
  await selectProvider(page, "Codex");
  const attach = page.getByRole("button", { name: "Attach files" });
  await expect(attach).toBeEnabled();
  await page.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("menuitemradio", { name: "Codex mini" }).click();
  await page.getByRole("menuitemradio", { name: "Low" }).click();
  await expect(attach).toHaveCount(0);
  await selectProvider(page, "Codex");
  await expect(attach).toBeEnabled();
});

test("switching providers and restricted models preserves explicit choices", async ({page}) => {
  await agentDaemon(page);
  await page.goto("/");
  await selectProvider(page,"Codex","High");
  for (const [field, choice] of [["Permissions","Auto-review"],["Speed","Flex"]]) {
    await page.getByRole("button",{name:new RegExp("^"+field+":")}).click();
    await page.getByRole("menuitemradio",{name:choice}).click();
  }
  await selectProvider(page,"Claude");
  await expect(page.getByRole("button",{name:"Permissions: Default permissions"})).toBeVisible();
  await page.reload();
  await selectProvider(page,"Codex","High");
  await expect(page.getByRole("button",{name:"Permissions: Auto-review"})).toBeVisible();
  await page.getByRole("button",{name:/^Model:/}).click();
  await page.getByRole("menuitemradio",{name:"Codex mini"}).click();
  await page.getByRole("menuitemradio",{name:"Low"}).click();
  await expect(page.getByRole("button",{name:"Permissions: Default permissions"})).toBeVisible();
  await page.getByRole("button",{name:/^Model:/}).click();
  await page.getByRole("menuitemradio",{name:"Codex model"}).click();
  await expect(page.getByRole("menuitemradio",{name:"High"})).toBeChecked();
  await page.getByRole("menuitemradio",{name:"High"}).click();
  await expect(page.getByRole("button",{name:"Speed: Flex"})).toBeVisible();
  await expect(page.getByRole("button",{name:"Permissions: Auto-review"})).toBeVisible();
});

test("usage stays open across the hover gap and the model picker still owns clicks", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const model = page.getByRole("button", { name: /^Model:/ });
  const trigger = page.getByRole("button", { name: "Claude Code usage" });
  await expect(trigger.getByRole("progressbar").first()).toBeVisible();
  const resetsAt = new Date(Date.now() + 167 * 60 * 60 * 1000).toISOString();
  await daemon.usage("claude", [{ ...weeklyQuota, used: 66, resetsAt }]);
  await model.hover();
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await model.focus();
  await expect(model).not.toHaveAttribute("aria-controls");
  const colors = () => trigger.evaluate(el => [el, ...el.querySelectorAll(".provider-icon, .provider-quota span")].map(node => getComputedStyle(node).color));
  const resting = await colors();
  await trigger.hover();
  const panel = page.locator(".tooltip");
  await expect(panel).toContainText("Resets in", { timeout: 350 });
  await expect(panel.getByRole("region", { name: "Usage Resets" })).toContainText("No usage resets available.");
  const reset = panel.locator(".provider-limit small");
  expect(await reset.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth;
  })).toBe(true);
  const hovered = await colors();
  expect(new Set(hovered).size).toBe(1);
  expect(hovered[0]).not.toBe(resting[0]);
  const refresh = panel.getByRole("button", { name: "Refresh usage" });
  const box = (await refresh.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 16 });
  await expect.poll(() => refresh.evaluate(el => el.matches(":hover"))).toBe(true);
  expect(await colors()).toEqual(hovered);
  await page.mouse.move(10, 180);
  await expect(panel).toHaveCount(0);
  expect(await colors()).toEqual(resting);
  await trigger.click();
  await expect(page.getByRole("dialog", { name: "Claude Code usage" })).toHaveCount(0);
  await expect(page.locator(".tooltip")).toHaveCount(1);
  await model.click();
  await expect(page.getByRole("menuitemradio").first()).toBeFocused();
  await expect(page.locator(".tooltip")).toHaveCount(0);
});

test("usage actions support keyboard focus and moving away cancels unconfirmed resets", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const trigger = page.getByRole("button", {name:"Claude Code usage"});
  await expect(trigger.getByRole("progressbar").first()).toBeVisible();
  const panel = page.getByRole("group", {name:"Claude Code usage"});
  await page.keyboard.press("Tab");
  await trigger.focus();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", {name:"Refresh usage"})).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toContainText("Opus reset");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.hover();
  await page.getByRole("group", {name:"Opus reset"}).getByRole("button", {name:"Use reset"}).click();
  await expect(page.getByRole("button", {name:"Confirm"})).toBeVisible();
  await page.mouse.move(10, 180);
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await trigger.hover();
  await expect(panel.getByRole("group", {name:"Opus reset"}).getByRole("button", {name:"Use reset"})).toBeVisible();
  expect(daemon.calls.filter(call => call.method === "login.usage.reset")).toHaveLength(0);
});

test("usage hands off to sign-in when authorization expires", async ({ page }) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const trigger = page.getByRole("button", { name: "Claude Code usage" });
  await expect(trigger.getByRole("progressbar").first()).toBeVisible();
  await daemon.usage("claude", [], { issue: "auth" });
  await trigger.hover();
  const panel = page.getByRole("group", { name: "Claude Code usage" });
  await panel.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in to Claude Code" })).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test("usage reset rows group effects and expiration with their own action", async ({ page }, testInfo) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const claude = page.getByRole("button", { name: "Claude Code usage" });
  const codex = page.getByRole("button", { name: "Codex usage" });
  await expect(claude.getByRole("progressbar").first()).toBeVisible();
  await expect(codex.getByRole("progressbar").first()).toBeVisible();
  const windows: QuotaWindow[] = [{ ...sessionQuota, used: 19 }, { ...weeklyQuota, used: 37 }];
  const expiresAt = new Date(Date.now() + 85 * 86400000).toISOString();
  const panel = page.locator(".tooltip");
  const screenshot = async (name: string) => {
    if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await panel.screenshot({
      scale: "css", path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/" + name + "-" + testInfo.project.name + ".png",
    });
  };
  const account = { label: "Account reset", description: "Refills your Codex account limits." };
  await daemon.usage("codex", windows, { resets: [
    { id: "account", ...account, count: 2, expiresAt: null },
    { id: "dated", ...account, count: 1, expiresAt },
  ] });
  await codex.hover();
  const accounts = panel.getByRole("group", { name: "Account reset" });
  await expect(accounts).toHaveCount(2);
  await expect(accounts.first()).toContainText("No expiration");
  await expect(accounts.last()).toContainText("Expires in");
  await screenshot("account");
  const geometry = await accounts.first().evaluate(row => {
    const title = row.querySelector("strong")!.getBoundingClientRect();
    const description = row.querySelector("p")!.getBoundingClientRect();
    const details = row.firstElementChild!.getBoundingClientRect();
    const button = row.querySelector("button")!.getBoundingClientRect();
    return { gap: description.top - title.bottom, beside: button.left >= details.right,
      offset: Math.abs(button.top - details.top) };
  });
  expect(geometry.gap).toBeLessThanOrEqual(4);
  expect(geometry.beside).toBe(true);
  expect(geometry.offset).toBeLessThan(1);
  await accounts.last().getByRole("button").click();
  await expect(accounts.last().getByRole("button", { name: "Confirm" })).toBeDisabled();
  await daemon.usage("codex", windows, { resets: [{ id: "fresh", ...account, count: 3, expiresAt, earliestOnly: true }] });
  await expect(panel).toContainText("Earliest known expiry");
  await expect(panel.getByRole("button", { name: "Confirm" })).toHaveCount(0);
  await page.mouse.move(10, 180);
  await daemon.usage("claude", windows, { resets: undefined });
  await claude.hover();
  await expect(panel).toContainText("Reset availability unknown.");
  await daemon.usage("claude", [...windows, { ...weeklyQuota, bucket: { id: "fable", name: "Fable" }, used: 63 }], {
    resets: [
      { id: "fable", label: "Fable reset", description: "Refills your session and Fable limits. Restores Fable’s share of your weekly limit.", count: 1, expiresAt },
      { id: "paused", label: "Weekly reset", description: "Refills only your weekly limit.", count: 2, blockedReason: "Paused by Claude" },
    ],
  });
  const fable = panel.getByRole("group", { name: "Fable reset" });
  await expect(fable).toContainText("Refills your session and Fable limits. Restores Fable’s share of your weekly limit.");
  await expect(fable).toContainText("1 left");
  await expect(fable.getByRole("button", { name: "Use reset" })).toBeEnabled();
  const paused = panel.getByRole("group", { name: "Weekly reset" });
  await expect(paused).toContainText("Paused by Claude");
  await expect(paused.getByRole("button")).toHaveCount(0);
  await screenshot("fable");
  await page.mouse.move(10, 180);
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await page.setViewportSize({ width: 305, height: 700 });
  await claude.hover();
  await expect(fable).toBeVisible();
  await expect.poll(() => fable.evaluate(el => {
    const details = el.firstElementChild!.getBoundingClientRect();
    const button = el.querySelector("button")!.getBoundingClientRect();
    return button.top >= details.bottom && el.scrollWidth <= el.clientWidth;
  })).toBe(true);
  await screenshot("narrow");
  const before = await fable.getByRole("button").boundingBox();
  await fable.getByRole("button", { name: "Use reset" }).click();
  const confirm = fable.getByRole("button", { name: "Confirm" });
  await expect(confirm).toBeDisabled();
  expect(await confirm.boundingBox()).toEqual(before);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await confirm.evaluate(button => {
      const animation = button.getAnimations()[0]!;
      animation.pause();
      animation.currentTime = 900;
    });
    await screenshot("waiting");
    await expect(confirm).toBeEnabled();
    await screenshot("ready");
  }
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(daemon.calls.some(c => c.method === "login.usage.reset")).toBe(false);
});

test("hovered usage confirms a specific reset before refreshing the bars", async ({page})=>{
  await page.clock.install();
  const daemon=await agentDaemon(page);
  await page.goto("/");
  const meter=page.getByRole("region",{name:"Claude Code",exact:true});
  const trigger=meter.getByRole("button",{name:"Claude Code usage"});
  await expect(meter.getByRole("progressbar").first()).toBeVisible();
  await daemon.usage("claude",[],{issue:"unavailable"});
  await expect(trigger).toContainText("Usage unavailable");
  await trigger.hover();
  const popup=page.getByRole("group",{name:"Claude Code usage"});
  await popup.getByRole("button",{name:"Refresh usage"}).click();
  const resets = popup.getByRole("region", { name: "Usage Resets" });
  const full = resets.getByRole("group", { name: "Full reset" });
  const opus = resets.getByRole("group", { name: "Opus reset" });
  await expect(full).toContainText("2 left");
  await expect(full).toContainText("Refills your session and weekly limits.");
  await expect(full.locator("time")).toHaveText(/^Expires in 2d 2h.*·.*\d/);
  await expect(opus).toContainText("Refills only your Opus weekly limit.");
  await expect(opus).toContainText("Expiration not provided");
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await popup.screenshot({scale:"css", path: process.env.UNIMUX_VISUAL_AUDIT_DIR+"/usage-resets.png"});
  const bounds = () => Promise.all([popup.boundingBox(), opus.boundingBox(), opus.getByRole("button").boundingBox()]);
  const before = await bounds();
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  await full.getByRole("button", { name: "Use reset" }).click();
  await page.clock.runFor(600);
  await opus.getByRole("button", { name: "Use reset" }).focus();
  await page.keyboard.down("Enter");
  await expect(full.getByRole("button", { name: "Use reset" })).toBeVisible();
  const confirm = opus.getByRole("button", { name: "Confirm" });
  await expect(confirm).toBeDisabled();
  await expect(confirm).toHaveClass(/button--primary/);
  const textBounds = () => confirm.evaluate(button => {
    const range = document.createRange();
    range.selectNodeContents(button.querySelector('[aria-hidden="false"]')!);
    return range.getBoundingClientRect().toJSON();
  });
  const waitingText = await textBounds();
  await expect(confirm).toHaveCSS("box-shadow", /inset/);
  const fill = await confirm.evaluate(button => {
    const animation = button.getAnimations()[0]!;
    animation.pause();
    animation.currentTime = 250;
    const quarter = 100 - parseFloat(getComputedStyle(button).backgroundSize);
    animation.currentTime = 500;
    return { quarter, half: 100 - parseFloat(getComputedStyle(button).backgroundSize) };
  });
  expect(fill.quarter).toBeGreaterThan(0);
  expect(fill.quarter).toBeLessThan(25);
  expect(fill.half).toBeCloseTo(50);
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) {
    await popup.screenshot({path: process.env.UNIMUX_VISUAL_AUDIT_DIR + "/usage-wait.png"});
  }
  expect(await bounds()).toEqual(before);
  await expect(resets).not.toContainText(/credit|can’t be undone|cancel/i);
  await expect(opus).toContainText("Refills only your Opus weekly limit.");
  const claims=()=>daemon.calls.filter(call=>call.method==="login.usage.reset");
  await page.clock.runFor(999);
  await expect(confirm).toBeDisabled();
  await confirm.evaluate(button => (button as HTMLButtonElement).click());
  await page.clock.runFor(1);
  await expect(confirm).toBeEnabled();
  await expect(confirm).toHaveCSS("animation-name", "none");
  expect(await textBounds()).toEqual(waitingText);
  await expect(confirm).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await bounds()).toEqual(before);
  expect(claims()).toHaveLength(0);
  await page.clock.resume();
  if (process.env.UNIMUX_VISUAL_AUDIT_DIR) await popup.screenshot({path: process.env.UNIMUX_VISUAL_AUDIT_DIR+"/usage-reset.png"});
  await confirm.click();
  await expect(popup).toContainText("Reset applied.");
  await expect(resets).toContainText("No usage resets available.");
  expect(claims().map(c=>c.params)).toEqual([{loginId:"claude",offer:"model"}]);
  await expect(popup.getByRole("progressbar",{name:"Opus Weekly used"})).toHaveAttribute("value","0");
  await expect(meter.getByRole("progressbar")).toHaveAttribute("value","80");
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("background controls and queued work resize the transcript without changing reading intent",async({page})=>{
  const daemon = await agentDaemon(page,{parity:true});
  await page.goto("/");
  await composer(page).fill("Tall opening\n".repeat(180));
  await sendButton(page).click();
  const list=page.locator(".agent-transcript");
  const gap=()=>list.evaluate(el=>Math.abs(el.scrollTop));
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await expect.poll(gap).toBe(0);
  const update=(kind:"command"|"subagent", status:"running"|"completed")=>
    daemon.emit({type:"background.updated",turnId:"turn-1",work:{id:kind,kind,title:kind,status,startedAt:startAt,originTurnId:"turn-1"}});
  await update("command","running");
  await expect(page.getByRole("button",{name:"1 Terminal"})).toBeVisible();
  await expect.poll(gap).toBe(0);
  await update("subagent","running");
  await expect(page.getByRole("button",{name:"1 Agent"})).toBeVisible();
  await expect.poll(gap).toBe(0);
  await list.evaluate(el=>{el.scrollTop = el.clientHeight - el.scrollHeight + 312;});
  await expect(page.getByRole("button",{name:"Jump to latest"})).toBeVisible();
  await update("command","completed");
  await update("subagent","completed");
  await expect(page.locator(".agent-background-track")).toHaveCount(0);
  await composer(page).pressSequentially("wrapped text ".repeat(24));
  await expect.poll(()=>list.evaluate(el=>el.scrollHeight - el.clientHeight + el.scrollTop)).toBe(312);
  await page.getByRole("button",{name:"Jump to latest"}).click();
  await expect.poll(gap).toBe(0);
  await composer(page).press("ControlOrMeta+Enter");
  await expect(composer(page)).toHaveValue("");
  await expect.poll(gap).toBe(0);
});

test("editing a new draft pins its initial permissions while another pane changes defaults", async ({page})=>{
  await agentDaemon(page);
  await page.goto("/");
  await expect(page.getByRole("button",{name:"Model: Sonnet Low"})).toBeVisible();
  await composer(page).fill("Keep these permissions");
  await page.keyboard.press("ControlOrMeta+d");
  const original = page.locator(".agent-window").first();
  const active = page.locator('.agent-window[data-active="true"]');
  await active.getByRole("button",{name:/^Permissions:/}).click();
  await page.getByRole("menuitemradio",{name:"Auto-review"}).click();
  await expect(active.getByRole("button",{name:"Permissions: Auto-review"})).toBeVisible();
  await page.reload();
  await expect(original.getByRole("textbox",{name:"Message"})).toHaveValue("Keep these permissions");
  await expect(original.getByRole("button",{name:"Permissions: Default permissions"})).toBeVisible();
});

test("login rows rename in place without shifting and reject invalid icon uploads", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.setViewportSize({width:680, height:480});
  await page.goto("/settings.html#providers");
  const manage = page.getByRole("button", {name:"Manage Claude Code logins"});
  await manage.click();
  const list = page.getByRole("group", {name:"Claude Code logins"});
  const row = list.locator(".settings-row");
  const rename = list.getByRole("button", {name:"Rename Claude Code"});
  const title = rename.locator("span");
  const pencil = rename.locator("svg");
  const signOut = list.getByRole("button", {name:"Sign out"});
  await expect(signOut).toBeVisible();
  const summary = manage.locator(".settings-disclosure-summary");
  for (const property of ["color", "font-size"]) {
    await expect(signOut).toHaveCSS(property, await summary.evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop), property));
  }
  await expect(pencil).toHaveCSS("opacity","0");
  const bounds = await row.boundingBox();
  const textBounds = await title.boundingBox();
  await signOut.hover();
  await expect(pencil).toHaveCSS("opacity","1");
  expect(await title.boundingBox()).toEqual(textBounds);
  await pencil.click();
  const editor = list.getByRole("textbox", {name:"Login name"});
  await expect(editor).toBeFocused();
  expect(await editor.evaluate(el => (el as HTMLInputElement).selectionEnd)).toBe("Claude Code".length);
  const textStart = () => editor.evaluate(el => {
    const style = getComputedStyle(el);
    return el.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft) - el.scrollLeft;
  });
  expect(await textStart()).toBe(textBounds?.x);
  await editor.fill("Discard");
  expect(await row.boundingBox()).toEqual(bounds);
  await editor.press("Escape");
  await expect(rename).toBeFocused();
  await title.click();
  await editor.fill("Home");
  await editor.press("Tab");
  const upload = list.getByRole("button", {name:"Upload SVG for Home"});
  const icon = upload.locator(".provider-icon");
  const original = await icon.evaluate(el => getComputedStyle(el).maskImage);
  await upload.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Upload SVG");
  await expect(icon).toHaveCSS("color", await row.evaluate(el => getComputedStyle(el).color));
  const chooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await chooser).setFiles({name:"invalid.svg",mimeType:"image/svg+xml",buffer:Buffer.from("invalid")});
  await expect(list.getByRole("alert")).toContainText("Choose a valid SVG");
  await expect(icon).toHaveCSS("mask-image",original);
  expect(daemon.calls.filter(c => c.method === "logins.update").map(c => c.params)).toEqual([{loginId:"claude",name:"Home"}]);
  await list.getByRole("button", {name:"Rename Home"}).click();
  await editor.fill("");
  await editor.press("Enter");
  await expect(rename).toBeVisible();

  const longName = "Personal development account ".repeat(4).trim();
  await rename.click();
  await editor.fill(longName);
  await editor.press("Enter");
  await list.getByRole("button", {name: `Rename ${longName}`}).click();
  await expect(editor).toBeFocused();
  expect(await textStart()).toBe(textBounds?.x);
  await page.keyboard.type("Work");
  await expect(editor).toHaveValue("Work");
});

test("two logins can share a model while drafts, permissions, usage and sessions stay isolated", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/");
  const settings = await providerSettings(page);
  const manage = settings.getByRole("button", {name:"Manage Codex logins"});
  await manage.click();
  await settings.getByRole("button", {name:"Add login"}).click();
  const editor = settings.getByRole("textbox", {name:"Login name"});
  await expect(editor).toBeFocused();
  await expect(settings.getByRole("dialog")).toHaveCount(0);
  await editor.fill("Work");
  await editor.press("Enter");
  const chooser = settings.waitForEvent("filechooser");
  await settings.getByRole("button", {name:"Upload SVG for Work"}).click();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
  await (await chooser).setFiles({name:"work.svg", mimeType:"image/svg+xml", buffer:svg});
  const mask = `url("data:image/svg+xml;base64,${svg.toString("base64")}")`;
  await expect(settings.getByRole("button", {name:"Upload SVG for Work"}).locator(".provider-icon")).toHaveCSS("mask-image",mask);
  const work = settings.getByRole("checkbox", {name:"Enable Work"});
  await expect(work).toBeChecked();
  await expect(page.getByRole("progressbar", {name:"Work Weekly usage"})).toBeVisible();
  await expect(page.getByRole("progressbar", {name:"Codex Weekly usage"})).toBeVisible();
  const model = page.getByRole("button", {name:/^Model:/});
  await model.click();
  const picker = page.getByRole("dialog", {name:"Model", exact:true});
  await expect(picker.locator(".choice-group")).toHaveText(["Claude Code","Codex","Work"]);
  await expect(picker.getByRole("menuitemradio",{name:"Codex model"})).toHaveCount(2);
  await page.keyboard.type("work");
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", {name:"High"}).click();
  await expect(model.locator(".provider-icon")).toHaveCSS("mask-image",mask);
  await page.getByRole("button", {name:/^Permissions:/}).click();
  await page.getByRole("menuitemradio", {name:"Auto-review"}).click();
  await composer(page).fill("Work only");
  await work.click();
  await expect(work).not.toBeChecked();
  await expect(sendButton(page)).toBeDisabled();
  await expect(page.getByText(/This login is disabled/)).toBeVisible();
  const global = settings.getByRole("checkbox", {name:"Codex",exact:true});
  await global.click();
  await expect(global).not.toBeChecked();
  await expect(page.getByRole("progressbar", {name:"Codex Weekly usage"})).toHaveCount(0);
  await global.click();
  await expect(global).toBeChecked();
  await expect(manage).toHaveAttribute("aria-expanded", "true");
  await expect(work).not.toBeChecked();
  await work.click();
  await expect(work).toBeChecked();
  await model.click();
  await picker.getByRole("menuitemradio",{name:"Codex model"}).first().click();
  await page.getByRole("menuitemradio", {name:"Low", exact:true}).click();
  await expect(page.getByRole("button",{name:"Permissions: Default permissions"})).toBeVisible();
  await model.click();
  await page.keyboard.type("work");
  await page.keyboard.press("Enter");
  await page.getByRole("menuitemradio", {name:"High"}).click();
  await expect(page.getByRole("button",{name:"Permissions: Auto-review"})).toBeVisible();
  await sendButton(page).click();
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  expect(daemon.calls.find(c => c.method === "session.create")?.params).toMatchObject({loginId:"managed-2",model:"codex-test"});
  await model.click();
  await expect(picker.locator(".choice-group")).toHaveText(["Work"]);
  await page.keyboard.press("Escape");
  await settings.getByRole("button",{name:"Rename Work"}).click();
  await editor.fill("Office");
  await editor.press("Enter");
  await expect(settings.getByRole("button", {name:"Upload SVG for Office"}).locator(".provider-icon")).toHaveCSS("mask-image",mask);
  await expect(page.getByRole("progressbar", {name:"Office Weekly usage"})).toBeVisible();
  await daemon.emit({type:"session.status",status:"idle",turnId:"turn-1"});
  await settings.getByRole("button",{name:"Remove Office"}).click();
  await settings.getByRole("button",{name:"Remove",exact:true}).click();
  await expect(page.getByText(/login is no longer available/)).toBeVisible();
  await composer(page).fill("Stay here");
  await expect(page.getByRole("article",{name:"You"})).toBeVisible();
  await expect(sendButton(page)).toBeDisabled();
});

test("Settings keeps sign-in inside the selected login and restores the login list on dismissal", async ({page}) => {
  const daemon = await agentDaemon(page);
  await page.goto("/settings.html#providers");
  await page.setViewportSize({width:420, height:320});
  const manage = page.getByRole("button", {name:"Manage Claude Code logins"});
  await expect(page.getByRole("heading", {name:"Enabled providers and logins"})).toBeVisible();
  const note = page.getByText(/default login shares your CLI account/);
  await expect(note).toBeVisible();
  await expect(manage).toHaveAttribute("aria-expanded", "false");
  const background = await manage.evaluate(el => getComputedStyle(el).backgroundColor);
  await manage.hover();
  await expect(manage).toHaveCSS("background-color", background);
  await manage.press("Enter");
  const list = page.getByRole("group", {name:"Claude Code logins"});
  await expect(list).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const codex = page.getByRole("button", {name:"Manage Codex logins"});
  await codex.click();
  await expect(list).toBeVisible();
  await expect(page.getByRole("group", {name:"Codex logins"})).toBeVisible();
  await expect(note).toHaveCount(1);
  const add = list.getByRole("button", {name:"Add login"});
  const label = list.locator(".settings-row-label").first();
  await expect(add).toHaveCSS("font-size", await label.evaluate(el => getComputedStyle(el).fontSize));
  await expect(add).toHaveCSS("gap", await label.evaluate(el => getComputedStyle(el).gap));
  expect((await add.boundingBox())?.x).toBe((await label.boundingBox())?.x);
  expect((await add.boundingBox())?.width).toBe((await list.locator(".settings-row").first().boundingBox())?.width);
  await list.getByRole("button",{name:"Sign out"}).click();
  const confirm = page.getByRole("dialog",{name:"Sign out Claude Code?"});
  await expect(confirm).toContainText("also signs out your CLI");
  await confirm.getByRole("button",{name:"Sign out"}).click();
  await list.getByRole("button",{name:"Sign in"}).click();
  const dialog = page.getByRole("dialog",{name:"Sign in to Claude Code"});
  await expect(dialog.getByRole("status",{name:"Preparing sign-in"})).toBeVisible();
  await expect(dialog.locator("form")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(list).toBeVisible();
  await expect.poll(() => daemon.calls.some(c => c.method === "login.auth" && c.params.action === "cancel" && c.params.loginId === "claude")).toBe(true);
  await manage.press("Space");
  await expect(list).toBeHidden();
  await expect(manage).toBeFocused();
  await expect(codex).toHaveAttribute("aria-expanded", "true");
});

test.describe("transcript stability", () => {
  const turnId = "turn-1";
  const userRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ type: "message.user" as const, turnId: "row-" + i, text: "Row " + i }));

  async function start(page: Page, options: Parameters<typeof agentDaemon>[1] = {}) {
    const daemon = await agentDaemon(page, options);
    await page.goto("/");
    await composer(page).fill("Start");
    await sendButton(page).click();
    await expect(page.getByRole("article", { name: "You" })).toBeVisible();
    const list = page.locator(".agent-transcript");
    async function seed(events: SeedEvent[]) {
      daemon.seedEvents(events);
      await page.reload();
      await expect(list.locator("[data-chat-row]").last()).toBeVisible();
    }
    return { daemon, list, seed };
  }

  // Compare the same content in viewport coordinates. The native offset alone
  // changes as content loads below a stationary reader.
  async function visibleMessages(page: Page) {
    return page.locator(".agent-transcript").evaluate(list => {
      const { top, bottom } = list.getBoundingClientRect();
      const visible = [];
      for (const row of list.querySelectorAll<HTMLElement>("[data-chat-row]")) {
        const box = row.getBoundingClientRect();
        if (box.top >= top && box.bottom <= bottom && !row.closest(".agent-work-range"))
          visible.push({ id: row.dataset.chatRow, y: Math.round(box.top - top) });
      }
      return visible;
    });
  }

  async function readingPosition(page: Page) {
    return (await visibleMessages(page))[0] ?? null;
  }

  async function nextPaint(page: Page) {
    await page.evaluate(() => new Promise<void>(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  }

  for (const kind of ["async final", "late commentary", "explicit commentary", "partial"] as const) {
    test(kind + " keeps progress visible until the actual answer", async ({ page }) => {
      const { daemon, list, seed } = await start(page);
      await seed(longTurn(128, turnId));
      const progress = list.getByText("Checking file 120", { exact: true });
      await expect(progress).toBeInViewport();
      const observed: boolean[] = [];
      for (let i = 0; i < 2; i++) {
        const itemId = "response-" + i;
        const text = "Progress update " + i;
        const phase = kind === "partial" ? "partial" : kind === "async final" ? "final" : "commentary";
        const delivery = kind === "async final" ? "async" as const : undefined;
        await daemon.emit({ type: "message.delta", turnId, itemId, delta: text, delivery,
          phase: kind === "late commentary" ? undefined : phase });
        await expect(list.getByText(text, { exact: true })).toBeVisible();
        observed.push(await progress.isVisible());
        await daemon.emit({ type: "message.assistant", turnId, itemId, text, phase, delivery,
          startSequence: daemon.nextSequence() - 1, startedAt: startAt });
        await nextPaint(page);
        observed.push(await progress.isVisible());
        await daemon.emit({ type: "tool.updated", turnId, itemId: "read-" + i, category: "read",
          name: "Read", status: "completed" });
        await expect(progress).toBeVisible();
      }
      await daemon.emit({ type: "message.assistant", turnId, itemId: "answer", phase: "final",
        text: "Finished", startSequence: daemon.nextSequence(), startedAt: startAt });
      await daemon.emit({ type: "session.status", turnId, status: "idle", outcome: "completed" });
      await expect(list.getByText("Finished", { exact: true })).toBeInViewport();
      await expect(progress).toHaveCount(0);
      expect(observed).toEqual([true, true, true, true]);
    });
  }

  for (const progress of ["commentary", "plans", "an open question", "a completion marker"] as const) {
    test(`a streaming final keeps folded pages of ${progress} out of the viewport`, async ({ page }) => {
      await page.setViewportSize({ width: 1126, height: 1662 });
      const { daemon, list, seed } = await start(page, { history: { pageSize: 100, delayMs: 12 } });
      const events = longTurn(744, turnId).map((row, index): SeedEvent => {
        if (index === 401 && progress === "an open question") return {
          type: "request.opened", request: { id: "question", turnId, kind: "question", responseMode: "message",
            questions: [{ id: "scope", prompt: "Which scope?", allowOther: true }] },
        };
        if (index === 401 && progress === "a completion marker") return {
          type: "session.status", turnId: "earlier", status: "idle", outcome: "completed", overlapping: true,
        };
        if (row.type !== "message.assistant") return row;
        if (index % 16 !== 0) return { type: "tool.updated", itemId: row.itemId, name: "Read", category: "read", status: "completed", turnId };
        return progress !== "plans" ? row
          : { type: "activity.updated", category: "plan", itemId: row.itemId, name: "Plan", status: "completed",
              turnId, progress: row.text };
      });
      await seed(events);
      const first = list.getByText("Checking file 0", { exact: true });
      await expect(first).toBeAttached();
      await nextPaint(page);
      const reads = () => daemon.calls.filter(c => c.method === "session.history").length;
      const before = reads();
      const itemId = "final";
      const startSequence = daemon.nextSequence();
      const delta = (text: string) => daemon.emit({ type: "message.delta", turnId, itemId, phase: "final", delta: text });
      await delta("Answer");
      const answer = list.getByText("Answer", { exact: true });
      await expect(answer).toBeInViewport();
      await expect(first).toHaveCount(0);
      // Sample the original screen location. A locator screenshot would follow
      // a moving word and could scroll the transcript back into place.
      const clip = await answer.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height };
      });
      const paint = () => page.screenshot({ clip, scale: "css" });
      const initial = await paint();

      // The answer stays on one line. No frame should replace the prompt above
      // it with an unloaded page, even while the session is still running.
      const sample = await list.evaluateHandle(viewport => {
        const positions = new Set<string>();
        let frame = 0;
        function capture() {
          const bounds = viewport.getBoundingClientRect();
          const tops = [".agent-message--user", ".agent-message--assistant"].map(selector => {
            const row = viewport.querySelector(selector)?.getBoundingClientRect();
            return row && row.top >= bounds.top && row.top < bounds.bottom ? Math.round(row.top - bounds.top) : "missing";
          });
          positions.add(tops.join(","));
          frame = requestAnimationFrame(capture);
        }
        capture();
        return () => { cancelAnimationFrame(frame); return [...positions]; };
      });
      for (let i = 0; i < 10; i++) {
        await delta(" word");
        await nextPaint(page);
        expect.soft((await paint()).equals(initial), `Changed first word after fragment ${i + 1}`).toBe(true);
      }
      const positions = await sample.evaluate(stop => stop());
      expect.soft(positions).toEqual([expect.stringMatching(/^\d+,\d+$/)]);
      expect.soft(reads() - before).toBe(0);
      expect(await list.evaluate(el => el.scrollTop)).toBe(0);

      await daemon.emit({ type: "message.assistant", turnId, itemId, phase: "final", text: "Answer" + " word".repeat(10),
        startSequence, startedAt: startAt });
      await daemon.emit({ type: "tool.updated", turnId, itemId: "resume", category: "read", name: "Read", status: "running" });
      await expect(first).toBeAttached();
      await expect(list.getByText("Checking file 736", { exact: true })).toBeInViewport();
      await daemon.emit({ type: "session.status", turnId, status: "idle", outcome: "completed" });
      await expect(first).toHaveCount(0);
      await expect(list.getByRole("article", { name: "You" })).toBeInViewport();
    });
  }

  test("interim answers preserve the reader across repeated activity", async ({ page }) => {
    const { daemon, list, seed } = await start(page);
    await seed(longTurn(400, turnId));
    await expect(list.getByText("Checking file 392", { exact: true })).toBeInViewport();
    await list.hover();
    await page.mouse.wheel(0, -620);
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(-620);
    const initial = await readingPosition(page);
    expect(initial).not.toBeNull();
    const trace = await list.evaluateHandle((viewport, id) => {
      const states = new Set<string>();
      let frame = 0;
      function sample() {
        const row = viewport.querySelector('[data-chat-row="' + CSS.escape(id) + '"]');
        const y = row && Math.round(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
        states.add(y === null ? "missing" : String(y));
        frame = requestAnimationFrame(sample);
      }
      sample();
      return () => { cancelAnimationFrame(frame); return [...states]; };
    }, initial!.id!);
    for (let i = 0; i < 2; i++) {
      await daemon.emit({ type: "message.assistant", turnId, itemId: "async-" + i, text: "Interim " + i,
        phase: "final", delivery: "async", startSequence: daemon.nextSequence(), startedAt: startAt });
      await nextPaint(page);
      await daemon.emit({ type: "tool.updated", turnId, itemId: "next-" + i, name: "Reading",
        category: "read", status: "running" });
      await nextPaint(page);
    }
    expect(await trace.evaluate(stop => stop())).toEqual([String(initial!.y)]);
  });

  test("loading earlier progress under a collapsed heading preserves the first message", async ({ page }) => {
    const gate = Promise.withResolvers<void>();
    const { daemon, list, seed } = await start(page, { history: { pageSize: 50, ready: gate.promise } });
    await seed(Array.from({ length: 150 }, (_, i) => ({
      type: "message.assistant", phase: "commentary", turnId, itemId: "progress-" + i,
      text: "Status " + i + ". " + "Line ".repeat(35),
    })));
    await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
    await expect(list.getByText(/^Status 100\./)).toBeInViewport();
    await expect.poll(() => daemon.calls.some(c => c.method === "session.history")).toBe(true);
    const before = await readingPosition(page);
    expect(before?.id).toContain("progress-100");
    gate.resolve();
    await expect.poll(async () => Number(await page.locator(".agent-transcript-region").getAttribute("data-retained-items"))).toBeGreaterThan(50);
    await nextPaint(page);
    expect(await readingPosition(page)).toEqual(before);
  });

  for (const update of [false, true]) {
    test("reconnect preserves the historical reader " + (update ? "after new activity" : "without updates"), async ({ page }) => {
      const { daemon, list, seed } = await start(page, { history: { pageSize: 100 } });
      await seed(userRows(550));
      for (const loaded of [200, 300, 400]) {
        await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
        await expect.poll(async () => Number(await page.locator(".agent-transcript-region").getAttribute("data-retained-items")))
          .toBeGreaterThanOrEqual(loaded);
      }
      const before = await readingPosition(page);
      expect(before).not.toBeNull();
      if (update) await daemon.emit({ type: "message.user", turnId: "latest", text: "New activity" });
      await nextPaint(page);
      expect(await readingPosition(page)).toEqual(before);
      const subscriptions = () => daemon.calls.filter(c => c.method === "session.subscribe").length;
      const count = subscriptions();
      await daemon.disconnect();
      await expect.poll(subscriptions).toBeGreaterThan(count);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
      await nextPaint(page);
      expect(await readingPosition(page)).toEqual(before);
    });
  }

  for (const span of ["the reading page", "both visible pages"]) {
    test(`reconnect refreshes ${span} without pulling the entire offline interval`, async ({ page }) => {
      const history: { pageSize: number; ready?: Promise<void> } = { pageSize: 100 };
      const { daemon, list, seed } = await start(page, { history });
      await seed(userRows(550));
      await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
      await expect.poll(async () => Number(await page.locator(".agent-transcript-region").getAttribute("data-retained-items")))
        .toBeGreaterThanOrEqual(200);
      if (span === "both visible pages") {
        await list.locator('[data-chat-row="user:row-447"]').evaluate(el => {
          const viewport = el.closest(".agent-transcript")!;
          viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 5;
        });
        await nextPaint(page);
      }
      const before = await visibleMessages(page);
      expect(before[0]?.id).toBe(span === "both visible pages" ? "user:row-447" : "user:row-450");
      expect(before.map(row => row.id)).toContain("user:row-451");
      const firstSequence = daemon.nextSequence() - 550;
      const reads = () => daemon.calls.filter(c => c.method === "session.history").length;
      const initial = reads();
      const gate = Promise.withResolvers<void>();
      history.ready = gate.promise;
      try {
        await daemon.disconnect();
        daemon.seedEvents([{
          type: "conversation.item", item: { type: "message.user", sessionId: "session", at: startAt,
            id: "user:row-450", sequence: firstSequence + 450, revision: daemon.nextSequence(),
            turnId: "row-450", text: "Refreshed row" },
        }, ...userRows(3000).map(row => ({ ...row, turnId: "offline-" + row.turnId, text: "Offline " + row.text }))]);
        await expect.poll(() => daemon.calls.filter(c => c.method === "session.subscribe").length).toBeGreaterThanOrEqual(3);
        await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
        await nextPaint(page);
        expect.soft(await visibleMessages(page)).toEqual(before);
      } finally {
        gate.resolve();
      }
      await expect(list.getByText("Refreshed row", { exact: true })).toBeInViewport();
      await nextPaint(page);
      expect(await visibleMessages(page)).toEqual(before);
      expect(reads() - initial).toBeLessThan(10);
      await page.getByRole("button", { name: "Jump to latest" }).click();
      await expect(list.getByText("Offline Row 2999", { exact: true })).toBeInViewport();
      await nextPaint(page);
      expect(await list.evaluate(el => el.scrollTop)).toBe(0);
      expect(reads() - initial).toBeLessThan(15);
    });
  }

  for (const destination of ["first missing page", "latest"] as const) {
    test(`navigating to the ${destination} during reconnect owns the reading position`, async ({ page }) => {
      const history: { pageSize: number; ready?: Promise<void> } = { pageSize: 100 };
      const { daemon, list, seed } = await start(page, { history });
      await seed(userRows(50));
      await list.evaluate(el => { el.scrollTop = -200; });
      await nextPaint(page);
      const gate = Promise.withResolvers<void>();
      history.ready = gate.promise;
      try {
        await daemon.disconnect();
        daemon.seedEvents(userRows(3000).map(row => ({ ...row, turnId: "offline-" + row.turnId, text: "Offline " + row.text })));
        const gap = list.locator('[data-transcript-key^="gap:"]');
        await expect(gap).toBeAttached();
        if (destination === "first missing page") {
          await gap.evaluate(el => {
            const viewport = el.closest(".agent-transcript")!;
            viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 80;
          });
          await expect(page.locator(".agent-history-loading")).toBeVisible();
        } else {
          await page.getByRole("button", { name: "Jump to latest" }).click();
          await expect(list.getByText("Offline Row 2999", {exact: true})).toBeInViewport();
        }
      } finally {
        gate.resolve();
      }
      await expect.poll(() => readingPosition(page)).not.toBeNull();
      await nextPaint(page);
      if (destination === "first missing page") {
        expect((await readingPosition(page))?.id).toMatch(/^user:offline-row-[0-9]$/);
      } else {
        await expect(list.getByText("Offline Row 2999", {exact: true})).toBeInViewport();
        expect(await list.evaluate(el => el.scrollTop)).toBe(0);
      }
      expect(daemon.calls.filter(c => c.method === "session.history").length).toBeLessThan(15);
    });
  }

  for (const prior of [200, 600]) {
    test(`a folded page refreshes an offline result after ${prior} steps`, async ({ page }) => {
      const { daemon, list, seed } = await start(page, { history: { pageSize: 100 } });
      const image = { type: "tool.updated", turnId, itemId: "image", category: "image", name: "Image" } as const;
      const read = (i: number) => ({ type: "tool.updated", turnId, itemId: String(i), name: "Read",
        category: "read", status: "completed" } as const);
      await seed(Array.from({ length: prior }, (_, i) => i === prior - 50 ? { ...image, status: "running" } : read(i)));
      await expect(list.getByRole("article", { name: "You" })).toBeInViewport();
      for (let i = prior; i < prior + 100; i++) await daemon.emit(read(i));
      await expect(list.locator('[data-chat-row="work:turn-1"]')).toContainText("Generating image");
      const reads = () => daemon.calls.filter(c => c.method === "session.history");
      const before = reads().length;
      const retained = Number(await page.locator(".agent-transcript-region").getAttribute("data-retained-items"));
      await daemon.disconnect();
      daemon.seedEvents([{ ...image, status: "completed", attachments: [
        { id: "b".repeat(64), name: "Generated image", mimeType: "image/png", size: 68 },
      ] }]);
      await expect(list.getByRole("img", { name: "Generated image" })).toBeInViewport();
      await nextPaint(page);
      // This fixture has consecutive sequences and the newest 100 arrive in the snapshot.
      const refreshed = reads().slice(before).map(c => c.params);
      expect(new Set(refreshed.map(p => p.before)).size).toBe(refreshed.length);
      expect(refreshed.reduce((sum, p) => sum + Number(p.before) - Number(p.after) - 1, 0)).toBe(retained - 100);
    });
  }

  test("a reply that settles offline stays anchored while its older page refreshes", async ({ page }) => {
    const history: { pageSize: number; ready?: Promise<void> } = { pageSize: 100 };
    const { daemon, list, seed } = await start(page, { history });
    const itemId = "reader";
    await seed([
      ...userRows(200),
      {type: "message.delta", turnId, itemId, phase: "commentary", delta: "Reading progress"},
      {type: "request.opened", request: {kind: "approval", id: "offline-approval", title: "Check access", turnId,
        choices: [{id: "allow", effect: "allow", scope: "once", label: "Approve once"}]}},
      ...userRows(98).map(row => ({...row, turnId: "later-" + row.turnId})),
    ]);
    await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
    await expect(list.getByText("Reading progress", { exact: true })).toBeInViewport();
    await expect.poll(async () => Number(await page.locator(".agent-transcript-region").getAttribute("data-retained-items")))
      .toBeGreaterThanOrEqual(200);
    await list.getByText("Reading progress", {exact: true}).evaluate(el => {
      const viewport = el.closest(".agent-transcript")!;
      viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 3;
    });
    await nextPaint(page);
    const before = await readingPosition(page);
    expect(before?.id).toBe("assistant:turn-1:reader");
    const approval = list.getByRole("region", {name: "Approval request"});
    await expect(approval).toBeInViewport();
    const gate = Promise.withResolvers<void>();
    history.ready = gate.promise;
    const count = () => daemon.calls.filter(c => c.method === "session.subscribe").length;
    const initial = count();
    try {
      await daemon.disconnect();
      daemon.seedEvents([
        {type: "message.assistant", turnId, itemId, phase: "commentary", text: "Reading progress complete"},
        {type: "request.closed", requestId: "offline-approval", resolution: {status: "expired"}},
        ...userRows(250).map(row => ({...row, turnId: "offline-" + row.turnId})),
      ]);
      await expect.poll(count).toBeGreaterThan(initial);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
      await nextPaint(page);
      expect.soft(await readingPosition(page)).toEqual(before);
      await expect(approval).toHaveCount(0);
    } finally {
      gate.resolve();
    }
    await expect(approval).toHaveCount(0);
    await expect(list.getByText("Reading progress complete", { exact: true })).toBeInViewport();
    await nextPaint(page);
    expect(await readingPosition(page)).toEqual(before);
  });

  test("an expanded command holds its layout while a newer revision loads", async ({ page }) => {
    const options: { itemFields?: Record<string, unknown>; itemReadReady?: Promise<void> } = {};
    const { daemon, list } = await start(page, options);
    const sequence = daemon.nextSequence();
    async function revise(version: number) {
      const { metadata, body } = splitItem({
        type: "tool.updated", id: "activity:turn-1:command", sessionId: "session",
        sequence, revision: daemon.nextSequence(), at: startAt, turnId, itemId: "command",
        name: "Command", category: "command", status: "running",
        detail: "Command details\n".repeat(22), output: "Version " + version + "\n" + "result\n".repeat(version === 1 ? 1500 : 3000),
      });
      expect(!!metadata.deferred).toBe(version > 1);
      options.itemFields = body;
      await daemon.emit({ type: "conversation.item", item: metadata });
    }
    await revise(1);
    await list.locator(".agent-work-summary-control").click();
    await list.getByText("Output", { exact: true }).click();
    const command = list.locator('[data-chat-row="activity:turn-1:command"]');
    await expect(command).toContainText("Version 1");
    await nextPaint(page);
    const height = () => command.evaluate(el => el.getBoundingClientRect().height);
    const before = await height();
    const reads = () => daemon.calls.filter(call => call.method === "session.item.read").length;
    const samples = [];
    for (const version of [2, 3, 4]) {
      const count = reads();
      const pending = Promise.withResolvers<void>();
      options.itemReadReady = pending.promise;
      try {
        await revise(version);
        await expect.poll(reads).toBeGreaterThan(count);
        await nextPaint(page);
        samples.push(await height());
        expect.soft(await command.locator("details[open]").count()).toBe(1);
        expect.soft(await command.getAttribute("aria-busy")).toBe("true");
        expect.soft(await command.textContent()).toContain("Version " + (version - 1));
      } finally {
        pending.resolve();
      }
      await expect(command.locator("summary")).toBeVisible();
      await expect(command.locator("[data-incomplete-body]")).toHaveCount(0);
      const open = await command.locator("details").evaluate((el: HTMLDetailsElement) => el.open);
      if (!open) await command.locator("summary").click();
      await expect(command).toContainText("Version " + version);
      expect.soft(open, "Output stayed open across revision " + version).toBe(true);
    }
    for (const sample of samples) expect(Math.abs(sample - before)).toBeLessThanOrEqual(1);
    const stale = Promise.withResolvers<void>();
    const count = reads();
    options.itemReadReady = stale.promise;
    try {
      await revise(5);
      await expect.poll(reads).toBeGreaterThan(count);
      options.itemReadReady = undefined;
      await revise(6);
      await expect(command).toContainText("Version 6");
    } finally {
      stale.resolve();
    }
    await nextPaint(page);
    await expect(command).not.toHaveAttribute("aria-busy", "true");
    await expect(command).toContainText("Version 6");
    await expect(command).not.toContainText("Version 5");
  });

  for (const scenario of ["success", "retry", "resize"] as const) {
    test(`a remounted large reply reserves its measured space during a pending read (${scenario})`, async ({ page }) => {
      const options: { itemFields?: Record<string, unknown>; itemReadReady?: Promise<void>; failItemRead?: boolean } = {};
      const { daemon, list } = await start(page, options);
      if (scenario === "success") {
        for (const row of userRows(40)) await daemon.emit({ ...row, turnId: "earlier-" + row.turnId });
      }
      const text = Array.from({ length: 225 }, (_, i) => "Paragraph " + i + ". " + "body ".repeat(16)).join("\n\n");
      const sequence = daemon.nextSequence();
      const { metadata, body } = splitItem({
        type: "message.assistant", turnId, itemId: "large", id: "assistant:turn-1:large", text,
        sessionId: "session", sequence, revision: sequence, startSequence: sequence, startedAt: startAt, at: startAt,
      });
      expect(metadata.deferred).toBe(true);
      options.itemFields = body;
      await daemon.emit({ type: "conversation.item", item: metadata });
      const reply = list.locator('[data-transcript-key="assistant:turn-1:large"]');
      await expect(reply.getByText(/^Paragraph 224\./)).toBeAttached();
      await nextPaint(page);
      const { full, rowTop } = await reply.evaluate(el => ({
        full: el.getBoundingClientRect().height,
        rowTop: el.getBoundingClientRect().top - el.parentElement!.getBoundingClientRect().top,
      }));
      for (const row of userRows(85)) await daemon.emit(row);
      await expect(reply).toHaveCount(0);
      const pending = Promise.withResolvers<void>();
      options.itemReadReady = pending.promise;
      options.failItemRead = scenario === "retry";
      let during;
      try {
        await list.evaluate((el, offset) => { el.scrollTop = el.clientHeight - el.scrollHeight + offset; }, rowTop);
        await expect(reply).toBeInViewport();
        await nextPaint(page);
        during = await reply.evaluate(el => el.getBoundingClientRect().height);
        if (scenario === "resize") {
          await page.setViewportSize({width: 540, height: 680});
          await expect.poll(() => reply.evaluate(el => el.getBoundingClientRect().height)).toBeLessThan(full / 2);
        }
        if (scenario === "success") {
          await list.evaluate((el, offset) => { el.scrollTop += offset; }, full / 2);
          await nextPaint(page);
          await expect(reply.getByRole("status", {name:"Loading full content…"})).toBeInViewport();
        }
      } finally {
        pending.resolve();
      }
      if (scenario === "retry") {
        const retry = reply.getByRole("button", {name:"Retry loading content"});
        await expect(retry).toBeVisible();
        expect(await reply.evaluate(el => el.getBoundingClientRect().height)).toBeLessThan(full / 2);
        options.failItemRead = false;
        await retry.click();
      }
      await expect(reply.getByText(/^Paragraph 224\./)).toBeAttached();
      expect(Math.abs(during - full)).toBeLessThanOrEqual(1);
    });
  }

  test("separate edits to the same file keep independent disclosure choices", async ({ page }) => {
    const { daemon, list } = await start(page);
    await daemon.emit({ type: "tool.updated", turnId, itemId: "edit", name: "Edit", category: "edit", status: "completed",
      fileChanges: ["+first", "+second"].map(diff => ({ path: "a.ts", operation: "update", diff })) });
    const fold = list.locator(".agent-work-summary-control");
    await fold.click();
    await list.locator("summary").first().click();
    await expect(list.locator(".agent-diff")).toHaveText("+first");
    await fold.click();
    await expect(list.locator(".agent-diff")).toHaveCount(0);
    await fold.click();
    await expect(list.locator("summary")).toHaveCount(2);
    await nextPaint(page);
    expect(await list.locator("details[open]").count()).toBe(1);
    await expect(list.locator(".agent-diff")).toHaveText("+first");
  });

  test("an opened tool detail survives leaving the mounted window", async ({ page }) => {
    const { daemon, list } = await start(page);
    await daemon.emit({ type: "tool.updated", turnId, itemId: "cmd", name: "Command",
      status: "completed", category: "command", output: "Command output" });
    const fold = list.locator(".agent-work-summary-control");
    await fold.click();
    await list.getByText("Output", { exact: true }).click();
    const result = list.getByText("Command output", { exact: true });
    await expect(result).toBeVisible();
    await composer(page).focus();
    for (const row of userRows(86)) await daemon.emit(row);
    await list.evaluate(el => { el.scrollTop = 0; });
    await expect(list.locator("details")).toHaveCount(0);
    expect.soft(await copyAllRows(page, list)).toContain("Command output");
    await page.evaluate(() => document.getSelection()?.removeAllRanges());
    await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(list.locator("details")).toBeVisible();
    await nextPaint(page);
    expect(await result.isVisible()).toBe(true);
    await list.getByText("Output", { exact: true }).click();
    await expect(result).toHaveCount(0);
    await fold.click();
    await fold.click();
    await expect(list.locator("details")).toBeVisible();
    await expect(result).toHaveCount(0);
  });

  const formats = {
    paragraphs: (lines: string[]) => lines.join("\n\n"),
    lists: (lines: string[]) => lines.map(line => "- " + line).join("\n"),
    blockquotes: (lines: string[]) => lines.map(line => "> " + line).join("\n>\n"),
    tables: (lines: string[]) => "| Content |\n| --- |\n" + lines.map(line => "| " + line + " |").join("\n"),
  };
  for (const [format, render] of Object.entries(formats)) {
    for (const position of ["above", "below"] as const) {
      test(`a late image ${position} the reader preserves the reading position in ${format}`, async ({ page }) => {
        const gate = Promise.withResolvers<void>();
        await page.route("https://example.test/late.png", async route => {
          await gate.promise;
          await route.fulfill({ contentType: "image/png", body: previewImage });
        });
        const { daemon, list } = await start(page);
        const paragraphs = Array.from({ length: 75 }, (_, i) => "Paragraph " + i + ".");
        paragraphs.splice(position === "above" ? 0 : 60, 0, "![Chart](https://example.test/late.png)");
        const text = render(paragraphs);
        await daemon.emit({ type: "message.assistant", turnId, itemId: "chart", startedAt: startAt,
          startSequence: daemon.nextSequence(), text });
        const anchor = list.getByText("Paragraph 24.", { exact: true });
        const y = () => anchor.evaluate(el => el.getBoundingClientRect().top);
        await expect(anchor).toBeAttached();
        await nextPaint(page);
        await anchor.evaluate(el => {
          const viewport = el.closest(".agent-transcript")!;
          viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 70;
        });
        await expect(anchor).toBeInViewport();
        await nextPaint(page);
        const before = await y();
        // A correction one frame later would still pass the final position check.
        const sample = await anchor.evaluateHandle(node => {
          const top = node.getBoundingClientRect().top;
          let peak = 0, frame = 0;
          function measure() {
            peak = Math.max(peak, Math.abs(node.getBoundingClientRect().top - top));
            frame = requestAnimationFrame(measure);
          }
          measure();
          return () => { cancelAnimationFrame(frame); return peak; };
        });
        gate.resolve();
        await expect.poll(() => list.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
        await nextPaint(page);
        expect(Math.abs(await y() - before)).toBeLessThanOrEqual(1);
        expect(await sample.evaluate(stop => stop())).toBeLessThanOrEqual(1);
      });
    }
  }

  for (const result of ["loaded", "missing"] as const) {
    test(`a local image holds its place between file lookup and download (${result})`, async ({ page }) => {
      const file = Promise.withResolvers<void>();
      const download = Promise.withResolvers<void>();
      const requested = Promise.withResolvers<void>();
      await page.route("**/fixture-media/chart.png", async route => {
        requested.resolve();
        await download.promise;
        await route.fulfill(result === "loaded" ? { contentType: "image/png", body: previewImage } : { status: 404 });
      });
      const { daemon, list } = await start(page, { fileReady: file.promise });
      await daemon.emit({ type: "message.assistant", turnId, itemId: "chart", startedAt: startAt,
        startSequence: daemon.nextSequence(), text: "Results\n\n![Chart](chart.png)\n\nFollowing text." });
      const following = list.getByText("Following text.", { exact: true });
      await expect(following).toBeInViewport();
      const y = () => following.evaluate(node => node.getBoundingClientRect().top);
      const before = await y();
      try {
        file.resolve();
        await requested.promise;
        await nextPaint(page);
        expect.soft(await y()).toBeCloseTo(before, 0);
        await expect.soft(list.getByText("Chart", { exact: true })).toBeVisible({ timeout: 500 });
      } finally {
        download.resolve();
      }
      if (result === "loaded") {
        await expect(list.getByRole("img", { name: "Chart" })).toBeVisible();
        await expect.poll(y).toBeGreaterThan(before);
      } else {
        await expect(list.getByText("Open file", { exact: true })).toBeVisible();
        expect(await y()).toBeCloseTo(before, 0);
      }
    });
  }

  test("reconnecting retries failed previews even when the host renews the same URLs", async ({ page }) => {
    let available = false;
    await page.route("**/fixture-media/*.png", route => route.fulfill(available
      ? { contentType: "image/png", body: previewImage } : { status: 503 }));
    const { daemon, list } = await start(page, { fileBase: "http://127.0.0.1:1420/fixture-media/" });
    await daemon.emit({ type: "message.assistant", turnId, itemId: "images", startedAt: startAt,
      startSequence: daemon.nextSequence(), text: "![Chart](chart.png)",
      attachments: [{ id: "a".repeat(64), name: "Attachment.png", size: previewImage.length, mimeType: "image/png" }] });
    await expect(list.getByText("Open file", { exact: true })).toBeVisible();
    await expect(list.getByText(/Preview unavailable/)).toBeVisible();
    available = true;
    await daemon.disconnect();
    await expect(list.getByAltText("Chart")).toHaveJSProperty("naturalWidth", 320);
    await expect(list.getByAltText("Attachment.png")).toHaveJSProperty("naturalWidth", 320);
  });

  test("starting a list while streaming keeps an earlier local image painted", async ({ page }) => {
    await page.route("**/fixture-media/chart.png", route => route.fulfill({ contentType: "image/png", body: previewImage }));
    const options: { fileReady?: Promise<void>; fileBase?: string } = {};
    const { daemon, list } = await start(page, options);
    const startSequence = daemon.nextSequence();
    const delta = (text: string) => daemon.emit({ type: "message.delta", turnId, itemId: "chart", delta: text });
    await delta("Introduction\n\n![Chart](chart.png)\n\nFollowing text.\n\n");
    const painted = () => list.evaluate(el => {
      const img = el.querySelector("img");
      return !!img?.naturalWidth && getComputedStyle(img).visibility === "visible";
    });
    await expect.poll(painted).toBe(true);
    const original = await list.locator("img").elementHandle();
    const gate = Promise.withResolvers<void>();
    options.fileReady = gate.promise;
    try {
      await delta("- First list item");
      await expect(list.getByRole("listitem")).toHaveText("First list item");
      await nextPaint(page);
      expect.soft(await painted()).toBe(true);
      expect.soft(await original.evaluate(image => image.isConnected)).toBe(true);
      expect.soft(daemon.calls.filter(c => c.method === "session.file.url")).toHaveLength(1);
    } finally {
      gate.resolve();
    }
    await page.route("**/reconnected/chart.png", route => route.fulfill({ contentType: "image/png", body: previewImage }));
    options.fileBase = new URL("/reconnected/", page.url()).href;
    await daemon.disconnect();
    await expect(list.locator("img")).toHaveAttribute("src", /reconnected\/chart\.png$/);
    await page.route("**/reconnected/missing.png", route => route.fulfill({ status: 404 }));
    await daemon.emit({ type: "message.assistant", turnId, itemId: "chart",
      text: "![Corrected](missing.png)", startSequence, startedAt: startAt });
    await expect(list.getByText("Open file", { exact: true })).toBeVisible();
    await expect(list.locator("img")).toHaveCount(0);
  });

  for (const outcome of ["ready", "cancelled"] as const) {
    test(`the inert HTML preview stays painted until the final document is ${outcome}`, async ({ page }) => {
      const gate = Promise.withResolvers<void>();
      const requested = Promise.withResolvers<void>();
      let count = 0;
      await page.route("**/html-preview", async route => {
        if (++count === 2) {
          requested.resolve();
          await gate.promise;
        }
        await route.fulfill({ contentType: "text/html", headers: { "Content-Security-Policy": htmlPreviewPolicy }, body: htmlPreviewPage });
      });
      const { daemon, list } = await start(page);
      const activated = await page.evaluateHandle(() => {
        let count = 0;
        window.addEventListener("message", event => { if (event.data === "widget-activated") count++; });
        return () => count;
      });
      const text = '<div style="height:210px">Preview</div><script>parent.postMessage("widget-activated","*");document.querySelector("div").textContent="Interactive"</script>';
      const itemId = "html";
      const startSequence = daemon.nextSequence();
      await daemon.emit({ type: "message.delta", turnId, itemId, delta: text });
      const preview = list.frameLocator("iframe").getByText("Preview", { exact: true });
      await expect(preview).toBeVisible();
      await expect(list.frameLocator("iframe").locator("html")).toHaveJSProperty("inert", true);
      let painted;
      try {
        await daemon.emit({ type: "message.assistant", turnId, itemId, text, startSequence, startedAt: startAt });
        await requested.promise;
        await nextPaint(page);
        painted = await list.evaluate(el => Array.from(el.querySelectorAll("iframe")).some(frame =>
          getComputedStyle(frame).visibility === "visible" && frame.getBoundingClientRect().height > 0));
        expect(await activated.evaluate(read => read())).toBe(0);
        if (outcome === "cancelled") {
          await daemon.emit({ type: "message.assistant", turnId, itemId, text: "Corrected", startSequence, startedAt: startAt });
          await expect(list.getByText("Corrected", { exact: true })).toBeVisible();
          await expect(list.locator("iframe")).toHaveCount(0);
        }
      } finally {
        gate.resolve();
      }
      if (outcome === "ready") {
        await expect(list.locator("iframe")).toHaveCount(1);
        await expect(list.frameLocator("iframe").getByText("Interactive")).toBeVisible();
        await expect(list.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-forms");
      }
      await nextPaint(page);
      expect(await activated.evaluate(read => read())).toBe(outcome === "ready" ? 1 : 0);
      expect(painted).toBe(true);
    });
  }

  for (const steps of [2, 3]) {
    test(`height-dependent HTML settles instead of resizing the transcript every frame (${steps} steps)`, async ({ page }) => {
      await page.route("**/html-preview", route => route.fulfill({
        contentType: "text/html", headers: { "Content-Security-Policy": htmlPreviewPolicy }, body: htmlPreviewPage,
      }));
      const { daemon, list } = await start(page);
      const third = steps === 3 ? "@media (max-height:150px){.card{height:210px}}" : "";
      const text = `<div><style>.card{height:320px}@media (min-height:240px){.card{height:120px}}${third}
        @media (max-width:520px){.card{height:96px}}</style><div class="card">Preview</div></div>`;
      await daemon.emit({ type: "message.assistant", turnId, itemId: "responsive", text,
        startSequence: daemon.nextSequence(), startedAt: startAt });
      const frame = list.locator("iframe[data-painted]");
      await expect(frame).toBeVisible();
      const heights = await frame.evaluate(async el => {
        const values = [];
        for (let i = 0; i < 60; i++) {
          await new Promise(requestAnimationFrame);
          values.push(el.getBoundingClientRect().height);
        }
        return values.slice(-20);
      });
      expect([...new Set(heights)]).toEqual([320]);
      await expect(list.frameLocator("iframe").getByText("Preview")).toBeVisible();
      await page.setViewportSize({ width: 500, height: 680 });
      await expect(frame).toHaveCSS("height", "96px");
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(frame).toHaveCSS("height", "320px");
    });
  }

  test("interactive HTML can repeatedly grow and shrink to the same two heights", async ({ page }) => {
    await page.route("**/html-preview", route => route.fulfill({
      contentType: "text/html", headers: { "Content-Security-Policy": htmlPreviewPolicy }, body: htmlPreviewPage,
    }));
    const { daemon, list } = await start(page);
    const text = `<div style="height:120px"><button onclick="this.parentNode.style.height=this.parentNode.offsetHeight===120?'320px':'120px'">Resize</button></div>`;
    await daemon.emit({ type: "message.assistant", turnId, itemId: "interactive", text,
      startSequence: daemon.nextSequence(), startedAt: startAt });
    const frame = list.locator("iframe[data-painted]");
    await expect(frame).toHaveCSS("height", "120px");
    const resize = list.frameLocator("iframe").getByRole("button", {name: "Resize"});
    for (const height of [320, 120, 320, 120, 320, 120]) {
      await resize.click();
      await expect(frame).toHaveCSS("height", height + "px");
    }
  });

  async function pagedHistory(page: Page) {
    const history: { pageSize: number; ready?: Promise<void>; fail?: boolean } = { pageSize: 100 };
    const { daemon, list, seed } = await start(page, { history });
    await seed(userRows(1500));
    const requests = () => daemon.calls.filter(c => c.method === "session.history").length;
    for (let i = 0; i < 11; i++) {
      const count = requests();
      await list.evaluate(el => { el.scrollTop = -el.scrollHeight; });
      await expect.poll(requests).toBeGreaterThan(count);
      await nextPaint(page);
    }
    return { history, daemon, list, requests };
  }

  test("streaming never retries failed pages until the reader requests them again", async ({ page }) => {
    const { history, daemon, list } = await pagedHistory(page);
    const middle = () => list.evaluate(el => { el.scrollTop = -(el.scrollHeight - el.clientHeight) / 2; });
    // The bridge serializes sends. Distinct pages requested by one seek can
    // still arrive after the first error is visible. Only a repeated cursor is a retry.
    const start = daemon.calls.length;
    const reads = () => daemon.calls.slice(start).filter(call => call.method === "session.history").map(call => call.params.before);
    history.fail = true;
    await middle();
    await expect(page.getByText("History unavailable", { exact: true })).toBeVisible();
    await nextPaint(page);
    for (let i = 0; i < 6; i++) {
      await daemon.emit({ type: "message.delta", itemId: "new", turnId, phase: "commentary", delta: "working " });
      await nextPaint(page);
    }
    const failed = reads();
    expect(failed.length).toBeGreaterThan(0);
    expect(failed).toEqual([...new Set(failed)]);
    history.fail = false;
    await page.getByRole("button", { name: "Jump to latest" }).click();
    await expect(list.getByText("Row 1499", {exact:true})).toBeInViewport();
    await middle();
    await expect.poll(() => reads().filter(cursor => cursor === failed[0]).length).toBeGreaterThan(1);
    await expect.poll(() => readingPosition(page)).not.toBeNull();
  });

  test("a failed history read offers a retry in place and clears its own error", async ({ page }) => {
    const { history, list } = await pagedHistory(page);
    history.fail = true;
    await list.evaluate(el => { el.scrollTop = -(el.scrollHeight - el.clientHeight) / 2; });
    const error = page.getByText("History unavailable", { exact: true });
    await expect(error).toBeVisible();
    await expect.soft(page.getByText("Loading history…", { exact: true })).toBeHidden({ timeout: 500 });
    history.fail = false;
    const retry = page.getByRole("button", { name: "Retry loading history" });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(() => readingPosition(page)).not.toBeNull();
    await expect(error).toHaveCount(0);
    await expect(retry).toHaveCount(0);
  });

  test("a seek crossing two evicted pages still gives loading feedback", async ({ page }) => {
    const { history, list } = await pagedHistory(page);
    const pending = Promise.withResolvers<void>();
    history.ready = pending.promise;
    const loading = page.locator(".agent-history-loading");
    try {
      await list.evaluate(el => { el.scrollTop = -(el.scrollHeight - el.clientHeight) / 2; });
      const gap = list.locator('[data-transcript-key^="gap:"]').first();
      await expect(gap).toBeAttached();
      await gap.evaluate(el => {
        const viewport = el.closest(".agent-transcript")!;
        viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 100;
      });
      await expect(loading).toBeVisible();
      await gap.evaluate(el => {
        const viewport = el.closest(".agent-transcript")!;
        viewport.scrollTop += el.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top - viewport.clientHeight / 2;
      });
      await nextPaint(page);
      const coveredByTwoGaps = await list.evaluate(el => {
        const { top, bottom } = el.getBoundingClientRect();
        return [...el.querySelectorAll<HTMLElement>('[data-transcript-key^="gap:"]')].filter(row =>
          row.getBoundingClientRect().top < bottom && row.getBoundingClientRect().bottom > top).length === 2;
      });
      expect(coveredByTwoGaps).toBe(true);
      expect.soft(await readingPosition(page) !== null || await loading.isVisible()).toBe(true);
    } finally {
      pending.resolve();
    }
    await expect.poll(() => readingPosition(page)).not.toBeNull();
  });

  for (const motion of ["no-preference", "reduce"] as const) {
    test("activity label changes keep row geometry stable with motion " + motion, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: motion });
      const { daemon, list } = await start(page);
      const label = list.locator(".agent-work-summary-label");
      const history = await list.evaluateHandle(el => {
        const seen: number[] = [];
        const observer = new MutationObserver(() => {
          const text = el.querySelector(".agent-work-summary-label");
          if (!text) return;
          for (const animation of text.getAnimations()) {
            const effect = animation.effect;
            if (effect instanceof KeyframeEffect) seen.push(Number(effect.getKeyframes()[0]?.opacity));
          }
        });
        observer.observe(el, { characterData: true, childList: true, subtree: true });
        return { observer, seen };
      });
      const top = () => label.evaluate(el => el.getBoundingClientRect().top);
      const y = await top();
      for (let i = 0; i < 2; i++) {
        const item = { type: "tool.updated", turnId, itemId: "read-" + i, name: "Read", category: "read", paths: ["file" + i] } as const;
        await daemon.emit({ ...item, paths: [...item.paths], status: "running" });
        await expect(label).toHaveText("Reading file" + i);
        expect(await top()).toBeCloseTo(y, 0);
        await daemon.emit({ ...item, paths: [...item.paths], status: "completed" });
        await expect(label).toHaveText("Working");
      }
      const opacity = await history.evaluate(({ observer, seen }) => { observer.disconnect(); return seen; });
      test.info().annotations.push({ type: "label opacity", description: JSON.stringify(opacity) });
      if (motion === "reduce") expect(opacity).toEqual([]);
    });
  }

  test("slow initial history reveals the available page once and holds the bottom", async ({ page }) => {
    const gate = Promise.withResolvers<void>();
    const { daemon, list } = await start(page, { history: { pageSize: 12, ready: gate.promise } });
    daemon.seedEvents(longTurn(48, turnId));
    await page.reload();
    const messages = list.locator(".agent-transcript-messages");
    await expect(list.getByText("Checking file 40", { exact: true })).toBeAttached();
    await expect(messages).toHaveCSS("visibility", "hidden");
    await expect(messages).toBeVisible();
    const tail = list.getByText("Checking file 40", { exact: true });
    await expect(tail).toBeInViewport();
    const monitor = await messages.evaluateHandle(el => {
      let hidden = false;
      let frame = 0;
      function sample() {
        hidden ||= !el.isConnected || getComputedStyle(el).visibility !== "visible";
        frame = requestAnimationFrame(sample);
      }
      sample();
      return () => { cancelAnimationFrame(frame); return hidden; };
    });
    gate.resolve();
    await expect(list.getByText("Checking file 0", { exact: true })).toBeInViewport();
    await expect(tail).toBeInViewport();
    expect(await list.evaluate(el => el.scrollTop)).toBe(0);
    expect(await monitor.evaluate(stop => stop())).toBe(false);
  });
});
