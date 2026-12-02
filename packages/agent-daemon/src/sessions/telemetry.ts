import { randomUUID } from "node:crypto";
import type { ChatSettings, ContextWindow, McpServer, Observation, SessionTelemetry } from "@unimux/agent-protocol";
import type { ProviderSession } from "../providers/types.js";
import { errorMessage } from "../errors.js";

type Field = "context" | "mcp";
type Listener = (state: SessionTelemetry) => void;
type Source = { id: string; runtime: ProviderSession };
type Read = { dirty: boolean; version: number; force: boolean };
const intervals = { context: 5000, mcp: 15_000 };

/** Session observations outlive native processes. Reads never depend on a UI render. */
export class Telemetry {
  private state: SessionTelemetry;
  private source?: Source;
  private listeners = new Set<Listener>();
  private reads: Partial<Record<Field, Read>> = {};
  private timers: Partial<Record<Field, NodeJS.Timeout>> = {};
  private contextVersion = 0;

  constructor(
    context: Observation<ContextWindow> | undefined,
    private readonly saveContext: (context: Observation<ContextWindow>) => void,
    private readonly nextRevision?: () => number,
  ) {
    this.state = { revision: nextRevision?.() ?? 0, context: context ? { ...context, status: "stale" } : { status: "unknown" }, mcp: { status: "unknown" } };
  }

  get snapshot() { return this.state; }
  get watched() { return this.listeners.size > 0; }

  watch(listener: Listener) {
    const first = !this.watched;
    this.listeners.add(listener);
    if (first && this.source) {
      this.publish({ context: this.pending(this.state.context), mcp: this.pending(this.state.mcp) });
      this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.watched) this.clearTimers();
    };
  }

  attach(runtime: ProviderSession) {
    this.detach();
    this.source = { id: randomUUID(), runtime };
    this.publish({ runtimeId: this.source.id,
      context: this.pending(this.state.context), mcp: this.pending(this.state.mcp) });
    this.refresh();
  }

  detach() {
    this.source = undefined;
    this.reads = {};
    this.clearTimers();
    this.publish({ runtimeId: undefined, permissionSummary: undefined,
      context: { ...this.state.context, status: this.state.context.value ? "stale" : "unavailable" },
      mcp: { ...this.state.mcp, status: "unavailable" } });
  }

  metadata(activeSettings?: ChatSettings, permissionSummary?: string) {
    this.publish({ activeSettings, permissionSummary });
  }

  context(value: ContextWindow) {
    this.contextVersion++;
    const previous = this.state.context;
    const same = JSON.stringify(previous.value) === JSON.stringify(value);
    const context: Observation<ContextWindow> = { status: "ready", value, updatedAt: same ? previous.updatedAt : new Date().toISOString() };
    if (!same) this.saveContext(context);
    this.publish({ context });
  }

  resetContext() {
    this.contextVersion++;
    const context: Observation<ContextWindow> = { status: "unknown" };
    this.saveContext(context);
    this.publish({ context });
    this.invalidate("context");
  }

  invalidate(field: Field) {
    this.publish({ [field]: this.pending<ContextWindow | McpServer[]>(this.state[field]) });
    if (this.reads[field]) this.reads[field]!.dirty = true;
    else if (this.watched) this.read(field);
  }

  refresh(field?: Field, force = false) {
    if (!force && !this.watched) return;
    for (const key of field ? [field] : ["context", "mcp"] as const) this.read(key, force);
  }

  private pending<T>(observation: Observation<T>): Observation<T> {
    return { ...observation, status: observation.value !== undefined ? "stale" : "loading", error: undefined };
  }

  private read(field: Field, force = false) {
    const source = this.source;
    if (!source) return;
    if (source.runtime.closed) { this.detach(); return; }
    if (this.reads[field]) {
      if (force) { this.reads[field]!.dirty = true; this.reads[field]!.force = true; }
      return;
    }
    clearTimeout(this.timers[field]);
    const reader: (() => Promise<ContextWindow | McpServer[] | undefined>) | undefined = field === "context"
      ? source.runtime.readContext?.bind(source.runtime) : source.runtime.readMcp?.bind(source.runtime);
    if (!reader) {
      if (field === "context" && this.state.context.value) return;
      this.publish({ [field]: { ...this.state[field], status: "unsupported" } });
      return;
    }
    const read: Read = { dirty: false, version: this.contextVersion, force };
    this.reads[field] = read;
    let deadline: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Provider status read timed out")), 10_000);
      deadline.unref();
    });
    void Promise.race([Promise.resolve().then(() => reader()), timeout]).then(value => {
      if (this.source !== source || this.reads[field] !== read || read.dirty || source.runtime.closed) return;
      if (field === "context") {
        if (value && this.contextVersion === read.version) this.context(value as ContextWindow);
        else if (!value && this.contextVersion === read.version) this.publish({ context: {
          ...this.state.context, status: this.state.context.value ? "stale" : "unknown",
        } });
      } else if (value !== undefined) {
        this.publish({ mcp: { status: "ready", value: value as McpServer[], updatedAt: new Date().toISOString() } });
      } else this.publish({ mcp: { ...this.state.mcp, status: this.state.mcp.value ? "stale" : "unknown" } });
    }, error => {
      if (this.source !== source || this.reads[field] !== read || source.runtime.closed || field === "context" && this.contextVersion !== read.version) return;
      this.publish({ [field]: { ...this.state[field], status: this.state[field].value !== undefined ? "stale" : "unavailable", error: errorMessage(error) } });
    }).finally(() => {
      clearTimeout(deadline);
      if (this.source !== source || this.reads[field] !== read) return;
      delete this.reads[field];
      if (read.dirty && (this.watched || read.force)) { this.read(field, read.force); return; }
      if (!this.watched) return;
      this.timers[field] = setTimeout(() => this.read(field), intervals[field]);
      this.timers[field]!.unref();
    });
  }

  private clearTimers() {
    for (const timer of Object.values(this.timers)) clearTimeout(timer);
    this.timers = {};
  }

  private publish(patch: Partial<SessionTelemetry>) {
    const next = { ...this.state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = { ...next, revision: this.nextRevision?.() ?? this.state.revision + 1 };
    for (const listener of this.listeners) listener(this.state);
  }
}
