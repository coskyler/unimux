import { isBackgroundActive, type BackgroundWork } from "@unimux/daemon-protocol";
import { BackgroundWorkTracker } from "../background.js";
import { codexPages } from "./pages.js";
import type { CodexRpc } from "./rpc.js";

type Native = Record<string, unknown>;
const record = (value: unknown): Native | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Native : undefined;
const str = (value: unknown) => typeof value === "string" && value ? value : undefined;
const terminalKey = (thread: string, process: string) => JSON.stringify(["terminal", thread, process]);
const childKey = (thread: string) => JSON.stringify(["child", thread]);
const commandKey = (thread: string, item: string) => JSON.stringify([thread, item]);

/** Native child turns and terminal inventories are separate lifecycles. A command
 * belongs to foreground work until its owning turn settles, as in Paseo. */
export class CodexBackgroundWork {
  private readonly tracker: BackgroundWorkTracker;
  private readonly foreground = new Map<string, Map<string, Set<string>>>();
  private readonly childTurns = new Map<string, string>();
  private readonly completedNativeTurns = new Set<string>();
  private readonly childTitles = new Map<string, string>();
  private readonly commandOrigins = new Map<string, string>();
  private readonly terminals = new Map<string, { thread: string; process: string; itemId?: string }>();
  private readonly terminalOutcomes = new Map<string, "completed" | "failed">();
  private readonly stopConfirmed = new Set<string>();
  private readonly closedThreads = new Set<string>();
  private timer?: NodeJS.Timeout;
  private reading = false;
  private dirty = false;
  private closed = false;
  private unsupported = false;

  constructor(private readonly rpc: Pick<CodexRpc, "request" | "closed">, private readonly root: string,
    private readonly ownedThreads: () => readonly string[], emit?: (work: BackgroundWork) => void) {
    this.tracker = new BackgroundWorkTracker(emit);
  }

  childStarted(thread: string, info?: Native, origin?: string, title?: string) {
    this.closedThreads.delete(thread);
    const key = childKey(thread);
    if (origin) this.tracker.linkOrigin(key, origin);
    if (record(info?.status)?.type === "idle") return;
    const name = title ?? str(info?.agentNickname) ?? str(info?.agentRole) ?? this.childTitles.get(thread) ?? "Subagent";
    this.childTitles.set(thread, name);
    this.tracker.observe(key, { kind: "subagent", title: name, originTurnId: origin, status: "running" }, this.childStop(thread));
  }

  hasActiveChild(children: ReadonlySet<string>) {
    for (const thread of children) {
      const work = this.tracker.get(childKey(thread));
      if (work && isBackgroundActive(work)) return true;
    }
    return false;
  }

  childId(thread: string) { return this.tracker.get(childKey(thread))?.id; }

  collaboration(item: Native, origin?: string) {
    if (item.type === "subAgentActivity") {
      const child = str(item.agentThreadId);
      if (!child || !this.ownedThreads().includes(child) || child === this.root) return;
      if (item.kind === "started") this.childStarted(child, undefined, origin, str(item.agentPath));
      else if (item.kind === "completed" || item.kind === "interrupted") this.tracker.settle(childKey(child), item.kind);
      return;
    }
    if (item.type !== "collabAgentToolCall") return;
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((id): id is string => typeof id === "string" && id !== this.root && this.ownedThreads().includes(id)) : [];
    if (item.tool === "spawnAgent") {
      for (const child of receivers) this.childStarted(child, undefined, origin, str(item.prompt));
    }
    for (const [thread, state] of Object.entries(record(item.agentsStates) ?? {})) {
      if (!this.ownedThreads().includes(thread) || thread === this.root) continue;
      const status = str(record(state)?.status);
      const key = childKey(thread);
      const work = this.tracker.get(key);
      if (!work) continue;
      const message = str(record(state)?.message);
      if (status === "completed" || status === "interrupted" || status === "errored" || status === "failed" || status === "notFound" || status === "shutdown") {
        const outcome = status === "completed" || status === "interrupted" ? status : status === "shutdown" ? "unconfirmed" : "failed";
        if (work.status === "running" || work.status === "finishing") this.tracker.settle(key, outcome, message);
        else if (message && work.status === outcome) this.tracker.observe(key, { ...work, progress: message });
      }
    }
  }

  observe(thread: string, method: string, params: Native, origin?: string) {
    const turn = str(record(params.turn)?.id ?? params.turnId);
    const child = thread !== this.root;
    const turnKey = turn && JSON.stringify([thread, turn]);
    const settled = !!turnKey && this.completedNativeTurns.has(turnKey);
    if (method === "turn/started" && turn) {
      if (settled) return;
      let turns = this.foreground.get(thread);
      if (!turns) this.foreground.set(thread, turns = new Map());
      if (!turns.has(turn)) turns.set(turn, new Set());
      if (child && this.childTurns.get(thread) !== turn) {
        this.childTurns.set(thread, turn);
        const key = childKey(thread);
        const previous = this.tracker.get(key);
        this.tracker.observe(key, { kind: "subagent", title: this.childTitles.get(thread) ?? previous?.title ?? "Subagent", status: "running" },
          this.childStop(thread), "restart");
      }
    } else if (method === "turn/completed" && turn) {
      if (settled) return;
      this.foreground.get(thread)?.delete(turn);
      this.completedNativeTurns.add(turnKey!);
      if (this.completedNativeTurns.size > 2048) this.completedNativeTurns.delete(this.completedNativeTurns.values().next().value!);
      const currentTurn = this.childTurns.get(thread);
      if (child && (!currentTurn || currentTurn === turn)) {
        this.childTurns.delete(thread);
        const status = record(params.turn)?.status;
        this.tracker.settle(childKey(thread), status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : status === "failed" ? "failed" : "unconfirmed");
      }
      this.changed();
    } else if (method === "item/started" || method === "item/completed") {
      const item = record(params.item);
      if (!item) return;
      if (item.type === "commandExecution") {
        const itemId = str(item.id), process = str(item.processId);
        if (turn && !settled && (method === "item/started" || this.foreground.get(thread)?.has(turn))) {
          let turns = this.foreground.get(thread);
          if (!turns) this.foreground.set(thread, turns = new Map());
          let commands = turns.get(turn);
          if (!commands) turns.set(turn, commands = new Set());
          if (itemId) {
            const key = commandKey(thread, itemId);
            if (method === "item/completed") commands.delete(key); else commands.add(key);
          }
          if (process) {
            const key = terminalKey(thread, process);
            if (method === "item/completed") commands.delete(key); else commands.add(key);
          }
        }
        if (method === "item/started" && !settled) {
          if (itemId) this.terminalOutcomes.delete(commandKey(thread, itemId));
          if (process) this.terminalOutcomes.delete(terminalKey(thread, process));
        }
        if (method === "item/completed" && typeof item.exitCode === "number") {
          const outcome = item.exitCode === 0 ? "completed" : "failed";
          if (itemId) this.terminalOutcomes.set(commandKey(thread, itemId), outcome);
          if (process) this.terminalOutcomes.set(terminalKey(thread, process), outcome);
          while (this.terminalOutcomes.size > 2048) this.terminalOutcomes.delete(this.terminalOutcomes.keys().next().value!);
        }
        if (origin) this.linkCommand(thread, item, origin);
        this.changed();
      } else {
        this.collaboration(item, origin);
      }
    } else if (method === "thread/status/changed" && child) {
      const status = record(params.status);
      const type = str(status?.type);
      const work = this.tracker.get(childKey(thread));
      if (type === "active" && !work) this.childStarted(thread);
      if (type === "active" && this.tracker.get(childKey(thread))?.status === "running") {
        const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
        this.tracker.observe(childKey(thread), { kind: "subagent", title: this.tracker.get(childKey(thread))!.title, status: "running",
          progress: flags.includes("waitingOnApproval") ? "Awaiting approval" : flags.includes("waitingOnUserInput") ? "Awaiting input" : "" }, this.childStop(thread));
      } else if (type === "systemError") this.tracker.settle(childKey(thread), "failed");
    }
  }

  childRequest(thread: string, turn: string) {
    if (!this.childTurns.has(thread)) this.observe(thread, "turn/started", { turnId: turn });
    this.changed();
  }

  linkCommand(thread: string, item: Native, origin: string) {
    const itemId = str(item.id), process = str(item.processId);
    if (itemId) this.commandOrigins.set(commandKey(thread, itemId), origin);
    if (process) this.commandOrigins.set(terminalKey(thread, process), origin);
    while (this.commandOrigins.size > 2048) this.commandOrigins.delete(this.commandOrigins.keys().next().value!);
  }

  threadClosed(thread: string) {
    this.closedThreads.add(thread);
    this.childTurns.delete(thread);
    this.childTitles.delete(thread);
    this.foreground.delete(thread);
    this.tracker.settle(childKey(thread), "unconfirmed");
    for (const [key, terminal] of this.terminals) if (terminal.thread === thread) {
      this.tracker.settle(key, "unconfirmed");
      this.terminals.delete(key);
      this.stopConfirmed.delete(key);
    }
    this.changed();
  }

  changed() {
    if (this.closed || this.unsupported) return;
    this.dirty = true;
    if (!this.reading) this.schedule(100);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.refresh(); }, ms).unref();
  }

  private async refresh() {
    if (this.closed || this.unsupported || this.reading || this.rpc.closed) return;
    this.reading = true;
    this.dirty = false;
    const seen = new Map<string, { thread: string; process: string; itemId?: string; title: string; command?: string; origin?: string }>();
    let failed = false;
    try {
      for (const thread of this.ownedThreads().filter(id => !this.closedThreads.has(id))) {
        for await (const page of codexPages(this.rpc,"thread/backgroundTerminals/list",{threadId:thread})) {
          for (const raw of page) {
            const row = record(raw);
            const process = str(row?.processId), itemId = str(row?.itemId);
            if (!process) throw new Error("Background terminal has no native ID");
            const key = terminalKey(thread, process);
            const itemKey = itemId ? commandKey(thread, itemId) : undefined;
            if ([...(this.foreground.get(thread)?.values() ?? [])].some(commands => commands.has(key) || !!itemKey && commands.has(itemKey))) continue;
            seen.set(key, { thread, process, itemId, title: "Background command", command: str(row?.command),
              origin: this.commandOrigins.get(key) ?? (itemKey ? this.commandOrigins.get(itemKey) : undefined) });
          }
        }
      }
      if (this.closed || this.dirty) return;
      for (const [key, row] of seen) {
        const existing = this.terminals.has(key);
        this.terminals.set(key, { thread: row.thread, process: row.process, itemId: row.itemId });
        this.tracker.observe(key, { kind: "command", title: row.title, command: row.command, originTurnId: row.origin, status: "running" },
          async () => {
            const native = this.terminals.get(key);
            if (!native || !this.ownedThreads().includes(native.thread) || this.closed) throw new Error("Background terminal is no longer running");
            const id = this.tracker.get(key)?.id;
            const result = record(await this.rpc.request("thread/backgroundTerminals/terminate", { threadId: native.thread, processId: native.process }));
            if (result?.terminated !== true) throw new Error("Codex did not confirm terminal termination");
            const work = this.tracker.get(key);
            if (this.closed || !work || work.id !== id) return;
            if (this.terminals.has(key)) this.stopConfirmed.add(key);
            else if (work.status === "exited") this.tracker.observe(key, { ...work, status: "interrupted" });
            this.changed();
          }, existing ? undefined : "restart");
      }
      for (const [key, terminal] of this.terminals) if (!seen.has(key)) {
        // Absence is not success; use an explicit exit code or stop acknowledgement.
        const itemKey = terminal.itemId ? commandKey(terminal.thread, terminal.itemId) : undefined;
        const outcome = this.terminalOutcomes.get(key) ?? (itemKey ? this.terminalOutcomes.get(itemKey) : undefined);
        this.tracker.settle(key, this.stopConfirmed.delete(key) ? "interrupted" : outcome ?? "exited", "Terminal exited");
        this.terminalOutcomes.delete(key);
        if (itemKey) this.terminalOutcomes.delete(itemKey);
        this.terminals.delete(key);
      }
    } catch (error) {
      failed = true;
      if ((error as { code?: number })?.code === -32601) this.unsupported = true;
    } finally {
      this.reading = false;
      if (!this.closed && !this.unsupported && (this.dirty || failed || this.terminals.size)) this.schedule(this.dirty && !failed ? 100 : 2000);
    }
  }

  private childStop(thread: string) {
    const turn = this.childTurns.get(thread);
    if (!turn) return;
    return async () => {
      if (this.childTurns.get(thread) !== turn || !this.ownedThreads().includes(thread) || this.closed) throw new Error("Subagent run is no longer active");
      await this.rpc.request("turn/interrupt", { threadId: thread, turnId: turn });
    };
  }

  stop(id: string) { return this.tracker.stop(id); }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.tracker.close();
    this.terminals.clear();
  }
}
