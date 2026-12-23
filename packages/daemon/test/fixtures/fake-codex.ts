import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: { decision?: string; action?: string; content?: unknown; answers?: Record<string, { answers: string[] }> };
}

const lines = createInterface({ input: process.stdin });
let turn = 0;
let accountReads = 0;
let turnId = "";
const threadId = "fixture-codex-thread";
const nativeDefaults = { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false } };
let resumed = false;
let developerInstructions: unknown;
let callerSessionId: unknown;
let stallInterrupt = false;
let sendDiffs = true;
let background = false;
let visibleChild = false;
let finishReview: (() => void) | undefined;
let releasePolicy: (() => void) | undefined;
let activeGoal = false;
let interruptCommands = false;
let terminalCleanupFails = false;
let batchedSteers = false;
let pendingSteers: { item: Record<string, unknown>; text?: string }[] = [];
const commands = new Map<string, string>();

const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const reply = (id: number | undefined, result: unknown) => send({ id, result });
const notify = (method: string, params: Record<string, unknown>) =>
  send({ method, params: { threadId, turnId, ...params } });

function inspectMixedAttachments(input: {type?:string;text?:string;path?:string}[]) {
  try {
    if (input[0]?.text?.startsWith("inspect modalities")) {
      const paths = input[0].text.split("Attached file: ").slice(1).map(path => basename(path.trim()));
      return [...paths.map(name => "ref=" + name), ...input.slice(1).map(item => item.type + "=" + basename(item.path!))].join(",");
    }
    const prefix = "inspect mixed files\n\n";
    const text = input[0]?.text ?? "";
    if (!text.startsWith(prefix)) return;
    const paths = text.slice(prefix.length).split("\n").map(line => {
      if (!line.startsWith("Attached file: ")) throw new Error("Expected an attachment path");
      return line.slice("Attached file: ".length);
    });
    const expected = new Map([["notes.txt","fixture text"],["manual.pdf","%PDF-1.7 fixture"],["clip.mp4","0000ftypisomfixture"]]);
    const correct = input.length === 2 && input[1]?.type === "localImage" && !!input[1].path &&
      basename(input[1].path) === "diagram.png" &&
      readFileSync(input[1].path).subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
      paths.length === expected.size && new Set(paths).size === expected.size &&
      paths.every(path => expected.get(basename(path)) === readFileSync(path,"utf8"));
    return correct ? "Mixed attachments received" : "Invalid mixed attachments";
  } catch { return "Invalid mixed attachments"; }
}

function finish(text: string, status = "completed") {
  const item = { id: "assistant", type: "agentMessage", text };
  notify("item/agentMessage/delta", { itemId: item.id, delta: text });
  notify("item/completed", { item });
  notify("turn/completed", { turn: { id: turnId, status } });
}

lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line) as Message;
  if (method === "thread/start" || method === "thread/resume") {
    developerInstructions = params?.developerInstructions;
    callerSessionId = (params?.config as Record<string, unknown> | undefined)?.["shell_environment_policy.set.UNIMUX_SESSION_ID"];
  }
  if (method === "initialize") {
    const capabilities = params?.capabilities as { optOutNotificationMethods?: string[] } | undefined;
    sendDiffs = !capabilities?.optOutNotificationMethods?.includes("turn/diff/updated");
    reply(id, { userAgent: process.argv[2] ?? "unimux/0.156.0 (fixture)" });
  }
  if (method === "collaborationMode/list") {
    if (process.argv.includes("--no-modes")) send({ id, error: { code: -32601, message: "Method not found" } });
    else reply(id, { data: [{ mode: "default" }, { mode: "plan" }] });
  }
  if (method === "thread/start") {
    if (process.argv.includes("--early-request")) {
      send({ id: "early-mcp", method: "mcpServer/elicitation/request", params: {
        threadId, turnId: null, serverName: "fixture", mode: "form", message: "Before thread attach",
        requestedSchema: { type: "object", properties: {} },
      } });
    }
    reply(id, { thread: { id: threadId }, ...nativeDefaults,
      ...(process.argv.includes("--observations") && { model: "opened", reasoningEffort: "low", serviceTier: "default" }) });
  }
  if (method === "experimentalFeature/list") {
    reply(id, { data: [{ name: "guardian_approval", stage: "stable", enabled: !process.argv.includes("--manual") }], nextCursor: null });
  }
  if (method === "permissionProfile/list") {
    if (!process.argv.includes("--profiles")) send({ id, error: { code: -32601, message: "Method not found" } });
    else if (params?.cursor) reply(id, { data: [{ id: "review", allowed: true, description: "Workspace review" }], nextCursor: null });
    else reply(id, { data: [{ id: ":danger-full-access", allowed: process.argv.includes("--managed-options") }, { id: ":read-only", allowed: true }], nextCursor: "page2" });
  }
  if (method === "configRequirements/read") {
    if (finishReview) {
      finishReview();
      finishReview = undefined;
      releasePolicy = () => reply(id, { requirements: { allowedApprovalPolicies: ["on-request"] } });
      return;
    }
    if (process.argv.includes("--managed-options")) reply(id, { requirements: {
      models: { newThread: { model: "host/protected", modelReasoningEffort: "deep", serviceTier: "burst" } },
      autoReview: { requiredOnModels: ["protected"] },
    } });
    else if (process.argv.includes("--unknown-requirements")) send({ id, error: { code: -32601, message: "Method not found" } });
    else reply(id, { requirements: process.argv.includes("--restricted-permissions") ?
      { allowedApprovalPolicies: ["on-request"], allowedSandboxModes: ["read-only"], allowedApprovalsReviewers: ["user"] } : null });
  }
  if (method === "config/read") reply(id, { config: process.argv.includes("--mixed-tiers") ? { service_tier: "flex" } : process.argv.includes("--configured") ? { model: "fixture", model_reasoning_effort: "high", service_tier: "priority" } : {} });
  if (method === "thread/settings/update") reply(id, {});
  if (method === "app/installed") reply(id, { apps: [{ id: "notion-app", runtimeName: "Notion", enabled: true, callable: true }] });
  if (method === "app/read") reply(id, { apps: [{ id: "notion-app", name: "Notion" }] });
  if (method === "mcpServerStatus/list") reply(id, { data: process.argv.includes("--runtime-status") ? [
    {name:"docs", runtimeStatus:"connected"},
    {name:"Notion", environmentId:"local", runtimeStatus:"authenticationRequired", authStatus:"notLoggedIn"},
    {name:"notes", runtimeStatus:"starting"},
    {name:"disabled", runtimeStatus:"disabled", authStatus:"notLoggedIn"},
  ] : [], nextCursor:null });
  if (method === "mcpServer/oauth/login") reply(id, { authorizationUrl:"https://example.test/sign-in", loginId:"fixture-mcp" });
  if (method === "model/list" && process.argv.includes("--managed-options")) {
    reply(id, { data: [
      { model: "fixture", displayName: "Fixture", isDefault: true, serviceTiers: [{ id: "priority", name: "Fast" }],
        supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "deep" }] },
      { model: "host/protected", displayName: "Protected", serviceTiers: [{ id: "burst", name: "Burst" }],
        defaultReasoningEffort: "high", supportedReasoningEfforts: [
          { reasoningEffort: "high" }, { reasoningEffort: "deep", description: "Provider's deep reasoning" },
        ] },
    ], nextCursor: null });
  } else if (method === "model/list" && process.argv.includes("--model-inputs")) {
    reply(id, { data: [
      { model: "written", displayName: "Text", isDefault: true, inputModalities: ["text"] },
      { model: "media", displayName: "Media", inputModalities: ["text", "image", "audio", "unknown"] },
      { model: "legacy", displayName: "Legacy" },
    ], nextCursor: null });
  } else if (method === "model/list" && process.argv.includes("--mixed-tiers")) {
    reply(id, { data: [
      { model: "one", displayName: "One", defaultServiceTier: "burst",
        serviceTiers: [{ id: "burst", name: "Burst", description: "Native tier" }], additionalSpeedTiers: ["fast"] },
      { model: "two", displayName: "Two", serviceTiers: [], additionalSpeedTiers: ["flex"], defaultServiceTier: "unavailable" },
      { model: "three", displayName: "Three", additionalSpeedTiers: ["flex"] },
    ], nextCursor: null });
  } else if (method === "model/list") reply(id, { data: [{ model: "fixture", displayName: "Fixture", isDefault: true,
    supportedReasoningEfforts: [{ reasoningEffort: "high" }], serviceTiers: [{ id: "priority", name: "Fast" },
      ...(process.argv.includes("--flex") ? [{ id: "flex", name: "Catalog Flex" }] : [])] }], nextCursor: null });
  if (method === "account/rateLimitResetCredit/consume") {
    const expected = process.argv.includes("--complete") ? "dated" : undefined;
    reply(id, { outcome: typeof params?.idempotencyKey === "string" && params.creditId === expected ? "reset" : "noCredit" });
  }
  if (method === "account/read" && process.argv.includes("--wake-on-verify") && ++accountReads === 2) {
    turnId = "wake";
    notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
  }
  if (method === "skills/list" && process.argv.includes("--wake-on-verify")) {
    notify("turn/completed", { turn: { id: "wake", status: "completed" } });
  }
  if (method === "account/read" && process.argv.includes("--profile")) {
    const profile = basename(process.env.CODEX_HOME ?? "");
    const isolated = profile && process.argv.includes('cli_auth_credentials_store="file"') &&
      process.argv.includes('model_provider="openai"') && !process.env.OPENAI_API_KEY;
    reply(id, { account: isolated ? {type:"chatgpt",email:profile+"@example.test"} : null, requiresOpenaiAuth:true });
  } else if (method === "account/read") reply(id, { account: process.argv.includes("--credit") ? {type:"chatgpt",email:"fixture@example.test",planType:"pro"} : null, requiresOpenaiAuth: true });
  if (method === "account/login/start") reply(id, { loginId: "fixture-login", authUrl: "https://auth.openai.com/oauth/authorize" });
  if (method === "account/rateLimits/read") {
    const account = { limitId: "codex", primary: { usedPercent: 42, windowDurationMins: 300 } };
    const credits = process.argv.includes("--complete") ? [
      { id: "first", resetType: "codexRateLimits", status: "available", expiresAt: null },
      { id: "dated", resetType: "codexRateLimits", status: "available", expiresAt: 4070908800,
        title: "Bonus reset", description: "Restores your current Codex allowance." },
      { id: "last", resetType: "codexRateLimits", status: "available", expiresAt: null },
    ] : process.argv.includes("--expiry") ? [
      { status: "available", expiresAt: 4102444800 },
      { status: "redeemed", expiresAt: 4039372800 },
      { status: "available", expiresAt: 4070908800 },
    ] : null;
    const resets = process.argv.includes("--credit") ? { rateLimitResetCredits: { availableCount: 3, credits } } : {};
    reply(id, process.argv.includes("--no-windows") ? resets : { ...resets, rateLimits: account, rateLimitsByLimitId: { codex: account,
      special: { limitId: null, limitName: "Special model", primary: { usedPercent: 15, windowDurationMins: 300 } },
    } });
  }
  if (method === "account/login/cancel") reply(id, {});
  if (method === "skills/list") {
    releasePolicy?.();
    releasePolicy = undefined;
    reply(id, { data: [{ cwd: process.cwd(), skills: [
      { name: "fixture-skill", path: "fixture/SKILL.md", description: "Fixture skill", enabled: true },
      ...["clear", "compact", "usage"].map(name => ({ name, path: `${name}/SKILL.md`, description: "Conflicting skill", enabled: true })),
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
  if (method === "thread/loaded/list") reply(id, { data: [threadId, ...(background ? ["child"] : []), ...(visibleChild ? ["visible-child"] : [])], nextCursor: null });
  if (method === "thread/read") reply(id, { thread: params?.threadId === "visible-child"
    ? { id: "visible-child", parentThreadId: threadId, status: { type: visibleChild ? "active" : "idle" } }
    : { status: { type: "idle" } } });
  if (method === "thread/backgroundTerminals/list") {
    if (params?.limit === 64) {
      const entries = params.threadId === threadId ? [...commands].map(([itemId, processId]) => ({ itemId, processId })) : [];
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
    reply(id, { thread: { id: threadId }, ...nativeDefaults });
  }
  if (method === "turn/start") {
    turnId = `fixture-turn-${++turn}`;
    if (process.argv.includes("--observations")) {
      notify("thread/settings/updated", { threadSettings: { model: "observed", effort: "medium", serviceTier: "new-tier",
        collaborationMode: { mode: "plan" }, activePermissionProfile: { id: "project" }, private: "unrelated" } });
      notify("thread/settings/updated", { threadId: "child", threadSettings: { model: "wrong" } });
    }
    batchedSteers = false;
    pendingSteers = [];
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
    if (process.argv.includes("--runtime-status")) notify("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 6500 }, modelContextWindow: 100000 } });
    if (text !== "approve") reply(id, { turn: { id: turnId, status: "inProgress" } });
    stallInterrupt = text === "stalled interrupt";
    interruptCommands = text === "interrupt commands" || text === "interrupt cleanup failure";
    terminalCleanupFails = text === "interrupt cleanup failure";
    const mixed = inspectMixedAttachments(input);
    if (mixed) { finish(mixed); return; }
    switch (text) {
      case "silent stream retry":
      case "announced stream retry": {
        const phase = text === "silent stream retry" ? "final_answer" : undefined;
        function stream(id: string, delta: string, classification = phase, delivery?: string) {
          notify("item/started", { item: { id, type: "agentMessage", phase: classification, delivery, text: "" } });
          notify("item/agentMessage/delta", { itemId: id, delta });
        }
        notify("item/completed", { item: { id: "complete", type: "agentMessage", text: "Independent reply", phase: "final_answer" } });
        stream("partial", "A partial answer", "partial_answer");
        stream("async", "An async reply", "final_answer", "async");
        stream("first", "Abandoned text");
        if (!phase) notify("error", { willRetry: true, error: { message: "Retrying" } });
        stream("second", "Recovered");
        notify("item/completed", { item: { id: "second", type: "agentMessage", text: "Recovered answer", phase } });
        notify("turn/completed", { turn: { id: turnId, status: "completed" } });
        break;
      }
      case "late delta":
      case "late completion": {
        for (const id of ["one", "two"]) {
          notify("item/started", { item: { id, type: "agentMessage", phase: "final_answer" } });
          notify("item/agentMessage/delta", { itemId: id, delta: "Opening words" });
        }
        if (text === "late delta") notify("item/agentMessage/delta", { itemId: "one", delta: " continued" });
        for (const id of text === "late delta" ? ["two"] : ["one", "two"])
          notify("item/completed", { item: { id, type: "agentMessage", phase: "final_answer", text: "Final " + id } });
        notify("turn/completed", { turn: { id: turnId, status: "completed" } });
        break;
      }
      case "unrelated stream retry":
        notify("item/agentMessage/delta", { itemId: "unrelated", delta: "Genuine unfinished reply" });
        notify("error", { willRetry: true });
        notify("item/agentMessage/delta", { itemId: "unrelated", delta: " continued" });
        notify("error", { threadId: "other", willRetry: true });
        notify("error", { turnId: "other", willRetry: true });
        notify("error", { willRetry: false });
        finish("Separate answer");
        break;
      case "async questions 40":
        notify("item/completed", { item: { id: "many-questions", type: "agentMessage", phase: "final_answer", delivery: "async",
          questions: Array.from({ length: 40 }, (_, i) => ({ title: `Question ${i + 1}?`, options: ["Yes", "No"] })) } });
        finish("Asked 40 questions.");
        break;
      case "questions 40":
        send({ id: "many-questions", method: "item/tool/requestUserInput", params: {
          threadId, turnId, questions: Array.from({ length: 40 }, (_, i) => ({
            id: String(i), question: `Question ${i + 1}?`, options: [{ label: "Yes" }, { label: "No" }],
          })),
        } });
        break;
      case "async question hold":
      case "async question fixture": {
        const question = {id:"question-item",type:"agentMessage",phase:"final_answer",delivery:"async",questions:[{title:"Which color?",options:["Blue","Green"]}],text:"Which color?"};
        // A delta can precede the first classification-bearing native event.
        notify("item/agentMessage/delta",{itemId:question.id,delta:question.text});
        notify("item/completed",{item:question});
        const commentary = {id:"comment",type:"agentMessage",phase:"commentary",text:"Checking options."};
        notify("item/started",{item:{...commentary,text:""}});
        notify("item/agentMessage/delta",{itemId:commentary.id,delta:commentary.text});
        notify("item/completed",{item:commentary});
        if (text !== "async question hold") finish("Let me know which color you prefer.");
        break;
      }
      case "tool media fixture": {
        const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII=";
        const mimeType = "image/png";
        notify("item/completed", { item: { id: "mcp", type: "mcpToolCall", server: "local", tool: "read", status: "completed",
          result: { content: [
            { type: "text", text: "file contents" }, { type: "image", data, mimeType },
            { type: "resource", resource: { uri: "example:preview", blob: data, mimeType } },
            { type: "image", data: "invalid", mimeType },
            { type: "resource", resource: { uri: "example:binary", blob: "AQIDBA==" } },
          ], structuredContent: { type: "image", data: "ordinary JSON" } } } });
        notify("item/completed", { item: { id: "dynamic", type: "dynamicToolCall", tool: "capture",
          contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64," + data }] } });
        finish("Checked the files.");
        break;
      }
      case "image output fixture": {
        notify("item/started",{item:{id:"generated",type:"imageGeneration",status:"inProgress"}});
        notify("item/completed",{item:{id:"generated",type:"imageGeneration",status:"completed",failure:null,result:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDh8AAAAASUVORK5CYII="}});
        notify("item/completed",{item:{id:"edit",type:"fileChange",status:"completed",changes:[{path:"settings.txt",kind:{type:"update"},diff:"-old\n+new"}]}});
        finish("Image generated.");
        break;
      }
      case "activity fixture": {
        const read = { id: "read", type: "commandExecution", command: "cat app.ts", commandActions: [{ type: "read", path: "app.ts" }] };
        notify("item/started", { item: { id: "thought", type: "reasoning", summary: [] } });
        notify("item/reasoning/summaryTextDelta", { itemId: "thought", summaryIndex: 0, delta: "Inspecting the layout" });
        notify("item/completed", { item: { id: "thought", type: "reasoning", summary: ["Inspecting the layout"] } });
        notify("item/started", { item: read });
        notify("item/commandExecution/outputDelta", { itemId: "read", delta: "fixture output" });
        notify("item/completed", { item: { ...read, exitCode: 0 } });
        notify("turn/plan/updated", { plan: [{ step: "Inspect", status: "completed" }, { step: "Validate", status: "inProgress" }] });
        notify("item/started", { item: { id: "command", type: "commandExecution", command: "npm test" } });
        notify("item/commandExecution/outputDelta", { itemId: "command", delta: "x".repeat(12000) + "last output" });
        // Unrelated native work must not become foreground activity.
        notify("item/reasoning/summaryTextDelta", { itemId: "unrelated", turnId: "another-turn", delta: "Wrong turn" });
        break;
      }
      case "inspect permissions":
        finish(JSON.stringify({ approval: params?.approvalPolicy, reviewer: params?.approvalsReviewer, sandbox: params?.sandboxPolicy, profile: params?.permissions }));
        break;
      case "inspect settings":
        finish(JSON.stringify({ developerInstructions, callerSessionId, resumed, model: params?.model, mode: params?.collaborationMode, approval: params?.approvalPolicy,
          speed: params?.serviceTier, effort: params?.effort, reviewer: params?.approvalsReviewer }));
        break;
      case "$fixture-skill inspect": {
        const skill = input[1];
        finish(skill?.type === "skill" && skill.name === "fixture-skill" && skill.path === "fixture/SKILL.md"
          ? "skill received" : "invalid skill input");
        break;
      }
      case "rate limit failure":
        notify("turn/completed", { turn: { id: turnId, status: "failed", error: { message: "Limit reached", codexErrorInfo: "usageLimitExceeded" } } });
        break;
      case "hold for multiple steers":
        batchedSteers = true;
        // fall through
      case "hold for steer":
        notify("item/agentMessage/delta", { itemId: "waiting", delta: "Ready for guidance" });
        break;
      case "inspect image":
        finish(input[1]?.type === "localImage" && input[1].path && readFileSync(input[1].path).subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "image received" : "missing image");
        break;
      case "mcp form":
        send({ id: "mcp-form", method: "mcpServer/elicitation/request", params: {
          threadId, turnId, serverName: "fixture", mode: "form", message: "Choose values",
          _meta: { persist: ["session"] },
          requestedSchema: { type: "object", properties: { name: { type: "string", enum: ["Blue", "Green"] }, confirmed: { type: "boolean" } }, required: ["name", "confirmed"] },
        } });
        break;
      case "dispatch reviewer": {
        notify("item/completed", { item: { type: "subAgentActivity", id: "spawn", kind: "started", agentThreadId: "reviewer", agentPath: "/root/reviewer" } });
        notify("turn/started", {threadId:"reviewer", turn:{id:"review",status:"inProgress"}});
        notify("item/completed", {item:{type:"subAgentActivity",id:"early-spawn",kind:"started",agentThreadId:"early",agentPath:"/root/early"}});
        notify("turn/started", {threadId:"early",turn:{id:"early-turn",status:"inProgress"}});
        notify("turn/completed", {threadId:"early",turn:{id:"early-turn",status:"completed",items:[{type:"agentMessage",text:"EARLY_RESULT"}]}});
        finish("Review dispatched");
        const complete = () => {
          notify("item/completed", {threadId:"reviewer",turnId:"review",item:{id:"reply",type:"agentMessage",text:"REVIEW_COMPLETE"}});
          notify("turn/completed", {threadId:"reviewer",turn:{id:"review",status:"completed",items:[]}});
        };
        if (process.argv.includes("--review-on-config")) finishReview = complete;
        else setTimeout(complete, 35);
        break;
      }
      case "Child early: EARLY_RESULT\nChild reviewer: REVIEW_COMPLETE": finish("Review summarized"); break;
      case "child approval":
        finish("parent finished");
        send({ method: "thread/started", params: { thread: { id: "child", parentThreadId: threadId } } });
        send({ method: "turn/started", params: { threadId: "child", turn: { id: "child-turn" } } });
        send({ id: "child-approval", method: "item/commandExecution/requestApproval", params: {
          threadId: "child", turnId: "child-turn", itemId: "child-tool", command: "echo child", cwd: process.cwd(),
        } });
        break;
      case "deny approval":
      case "stop approval":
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
              ? "x".repeat(57 * 1024) : "-before\n+after" },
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
      case "visible background": {
        visibleChild = true;
        const item = { type: "commandExecution", id: "background-command", processId: "background-process", command: "echo fixture" };
        commands.set(item.id, item.processId);
        notify("item/started", { item });
        notify("item/completed", { item });
        notify("thread/started", { thread: { id: "visible-child", parentThreadId: threadId, status: { type: "active" } } });
        notify("turn/started", { threadId: "visible-child", turn: { id: "visible-child-turn", status: "inProgress" } });
        notify("item/completed", { item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", receiverThreadIds: ["visible-child"], prompt: "Review layout", agentsStates: { "visible-child": { status: "running" } } } });
        finish("Started both background tasks");
        break;
      }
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
      case "interrupted turn":
        notify("turn/completed", { turn: { id: turnId, status: "interrupted" } });
        break;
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
  if (method === "turn/steer") {
    if (params?.expectedTurnId !== turnId || params?.threadId !== threadId) {
      send({ id, error: { code: -32000, message: "wrong turn" } });
    } else {
      const input = params?.input as { type?: string; text?: string; path?:string }[];
      if (input[0]?.text === "reject native") { send({ id, error: { code: -32600, message: "no active turn to steer" } }); return; }
      if (input[0]?.text === "uncertain native") { send({ id, error: { code: -32000, message: "fixture uncertain transport" } }); return; }
      reply(id, { turnId });
      pendingSteers.push({ item: { type: "userMessage", id: `steered-${String(params?.clientUserMessageId)}`, clientId: params?.clientUserMessageId, content: input }, text: input[0]?.text });
      if (!batchedSteers || pendingSteers.length >= 2) {
        for (const steer of pendingSteers) notify("item/completed", { item: steer.item });
        finish(inspectMixedAttachments(input) ?? ("Steered: " + pendingSteers.map(steer => steer.text).join(", ")));
        pendingSteers = [];
      }
    }
  }
  if (!method && String(id) === "mcp-form") finish(JSON.stringify(result));
  if (!method && String(id) === "child-approval") {
    send({ method: "turn/completed", params: { threadId: "child", turn: { id: "child-turn", status: "completed" } } });
  }
  if (method === "turn/interrupt") {
    if (params?.threadId === "visible-child" && params.turnId === "visible-child-turn") {
      visibleChild = false;
      reply(id, {});
      notify("turn/completed", { threadId: "visible-child", turn: { id: "visible-child-turn", status: "interrupted" } });
    } else if (interruptCommands) {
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
    const decision = result?.decision ?? "missing decision";
    notify("item/completed", { item: { id: "tool", type: "commandExecution",
      ...(decision === "decline" || decision === "cancel" ? { status: "declined" } : { status: "completed", exitCode: 0 }) } });
    finish(decision, decision === "cancel" ? "interrupted" : "completed");
  }
  if (!method && String(id) === "question") finish(result?.answers?.color?.answers[0] ?? "missing answer");
  if (!method && String(id) === "many-questions") finish(JSON.stringify(result?.answers ?? {}));
  if (!method && ["patch-approval", "network-approval", "stale-approval", "unsupported-approval"].includes(String(id))) {
    finish(result?.decision ?? "missing decision");
  }
});
