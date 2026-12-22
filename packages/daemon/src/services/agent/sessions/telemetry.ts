import type { ChatSettings, ContextWindow, Observation, SessionTelemetry } from "@unimux/daemon-protocol";
import type { ProviderSession } from "../providers/types.js";
import { errorMessage } from "../../../errors.js";

type Listener = (state: SessionTelemetry) => void;
type Read = { dirty: boolean; version: number; force: boolean };


/** Session observations outlive native processes. Reads never depend on a UI render. */
export class Telemetry {
  private state: SessionTelemetry;
  private source?: ProviderSession;
  private listeners = new Set<Listener>();
  private reading?: Read;
  private timer?: NodeJS.Timeout;
  private contextVersion = 0;

  constructor(
    context: Observation<ContextWindow> | undefined,
    private readonly saveContext: (context: Observation<ContextWindow>) => void,
    private readonly nextRevision?: () => number,
  ) {
    this.state = { revision: nextRevision?.() ?? 0, context: context ? { ...context, status: "stale" } : { status: "unknown" } };
  }

  get snapshot() { return this.state; }
  get watched() { return this.listeners.size > 0; }

  watch(listener: Listener) {
    const first = !this.watched;
    this.listeners.add(listener);
    if (first && this.source) {
      this.publish({ context: this.pending(this.state.context) });
      this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.watched) clearTimeout(this.timer);
    };
  }

  attach(runtime: ProviderSession) {
    this.detach();
    this.source = runtime;
    this.publish({ context: this.pending(this.state.context) });
    this.refresh();
  }

  detach() {
    this.source = undefined;
    this.reading = undefined;
    clearTimeout(this.timer);
    this.publish({ permissionSummary: undefined, appliedSettings: undefined,
      context: { ...this.state.context, status: this.state.context.value ? "stale" : "unavailable" } });
  }

  metadata(requestedSettings?: ChatSettings) {
    const source = this.source;
    if (source?.closed) this.detach();
    this.publish({ requestedSettings, appliedSettings: this.source?.appliedSettings?.(),
      permissionSummary: this.source?.permissionSummary?.() });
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
    this.invalidate();
  }

  invalidate() {
    this.publish({ context: this.pending(this.state.context) });
    if (this.reading) this.reading.dirty = true;
    else this.refresh();
  }

  private pending<T>(observation: Observation<T>): Observation<T> {
    return { ...observation, status: observation.value !== undefined ? "stale" : "loading", error: undefined };
  }

  refresh(force = false) {
    if (!force && !this.watched) return;
    const source = this.source;
    if (!source) return;
    if (source.closed) { this.detach(); return; }
    if (this.reading) {
      if (force) { this.reading.dirty = true; this.reading.force = true; }
      return;
    }
    clearTimeout(this.timer);
    const reader = source.readContext?.bind(source);
    if (!reader) {
      if (this.state.context.value) return;
      this.publish({ context: { ...this.state.context, status: "unsupported" } });
      return;
    }
    const read: Read = { dirty: false, version: this.contextVersion, force };
    this.reading = read;
    let deadline: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Provider status read timed out")), 10_000);
      deadline.unref();
    });
    void Promise.race([Promise.resolve().then(() => reader()), timeout]).then(value => {
      if (this.source !== source || this.reading !== read || read.dirty || source.closed) return;
      if (this.contextVersion !== read.version) return;
      if (value) this.context(value);
      else this.publish({ context: { ...this.state.context, status: this.state.context.value ? "stale" : "unknown" } });
    }, error => {
      if (this.source !== source || this.reading !== read || source.closed || this.contextVersion !== read.version) return;
      this.publish({ context: { ...this.state.context, status: this.state.context.value !== undefined ? "stale" : "unavailable", error: errorMessage(error) } });
    }).finally(() => {
      clearTimeout(deadline);
      if (this.source !== source || this.reading !== read) return;
      this.reading = undefined;
      if (read.dirty && (this.watched || read.force)) { this.refresh(read.force); return; }
      if (!this.watched) return;
      this.timer = setTimeout(() => this.refresh(), 5000);
      this.timer.unref();
    });
  }

  private publish(patch: Partial<SessionTelemetry>) {
    const next = { ...this.state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = { ...next, revision: this.nextRevision?.() ?? this.state.revision + 1 };
    for (const listener of this.listeners) listener(this.state);
  }
}
