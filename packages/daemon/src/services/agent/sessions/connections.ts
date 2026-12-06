import { randomUUID } from "node:crypto";
import type { ConnectionAction, ConnectionGroup } from "@unimux/daemon-protocol";
import type { ConnectionLease } from "../providers/types.js";
import type { SessionManager } from "./manager.js";

type Scope = Parameters<SessionManager["inspect"]>[0];
async function readInventory(lease: ConnectionLease, refresh: boolean) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Connection discovery timed out")), 30_000);
    timer.unref();
  });
  try { return await Promise.race([lease.source.read(refresh), timeout]); }
  finally { clearTimeout(timer); }
}

class Inspection {
  refs = 0;
  private pending?: Promise<ConnectionGroup[]>;
  private refreshing = false;
  private retry?: NodeJS.Timeout;
  private deadline = 0;
  private interval = 0;
  lease?: ConnectionLease;
  readonly ready: Promise<ConnectionLease>;
  readonly listeners = new Set<() => void>();
  private stop?: () => void;
  private closing?: Promise<void>;

  constructor(open: Promise<ConnectionLease>, private retire: () => void) {
    this.ready = open.then(lease => {
      this.lease = lease;
      this.stop = lease.source.subscribe?.(() => {
        for (const listener of this.listeners) listener();
        this.collect();
      });
      return lease;
    });
  }
  async read(lease: ConnectionLease, refresh: boolean): Promise<ConnectionGroup[]> {
    if (this.pending) {
      if (!refresh || this.refreshing) return this.pending;
      await this.pending;
      if (!lease.valid() || this.closing) throw new Error("Connection inspection expired");
      return this.read(lease, true);
    }
    clearTimeout(this.retry);
    if (refresh || !this.deadline) {
      this.deadline = performance.now() + 10_000;
      this.interval = 250;
    }
    this.refreshing = refresh;
    this.pending = readInventory(lease, refresh).then(groups => {
      if (!groups.some(group => group.discovery === "discovering")) return groups;
      const remaining = this.deadline - performance.now();
      if (remaining <= 0) return groups.map(group => group.discovery === "discovering"
        ? { ...group, discovery: "incomplete" as const } : group);
      if (this.listeners.size && !this.closing) {
        this.retry = setTimeout(() => {
          for (const listener of this.listeners) listener();
        }, Math.min(this.interval, remaining));
        this.retry.unref();
        this.interval = Math.min(this.interval * 2, 2000);
      }
      return groups;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  collect() {
    if (!this.listeners.size) clearTimeout(this.retry);
    if (!this.refs && !this.lease?.source.authenticating) this.retire();
  }
  close() {
    clearTimeout(this.retry);
    return this.closing ??= this.ready.then(async lease => {
      this.stop?.();
      await lease.release();
    }, () => {});
  }
}

/** An entry exists only while a view, request or native login owns it. */
export class ConnectionInspections {
  private sources = new Map<string, Inspection>();
  private entries = new Set<Inspection>();
  private stopped = false;
  constructor(private manager: Pick<SessionManager, "inspect">) {}

  async acquire(scope: Scope, changed: () => void) {
    if (this.stopped) throw new Error("Daemon is stopping");
    const key = "sessionId" in scope ? JSON.stringify([scope.sessionId]) : JSON.stringify([scope.provider, scope.cwd]);
    let entry = this.sources.get(key);
    if (!entry || (entry.lease && !entry.lease.valid())) {
      const created: Inspection = new Inspection(this.manager.inspect(scope), () => {
        if (this.sources.get(key) === created) this.sources.delete(key);
        void created.close().catch(error => console.error("Connection cleanup failed", error)).finally(() => this.entries.delete(created));
      });
      this.entries.add(created);
      this.sources.set(key, created);
      entry = created;
    }
    const current = entry;
    current.refs++;
    let lease: ConnectionLease;
    try {
      lease = await current.ready;
      if (this.stopped || !lease.valid()) throw new Error("Connection source changed. Reopen Connections.");
    } catch (error) { current.refs--; current.collect(); throw error; }
    current.listeners.add(changed);
    const run = async <T>(operation: () => Promise<T>) => {
      if (!lease.valid() || this.stopped) throw new Error("Connection source changed. Reopen Connections.");
      current.refs++;
      try { return await operation(); }
      finally { current.refs--; current.collect(); }
    };
    return {
      read: (refresh = false) => run(() => current.read(lease, refresh)),
      act: (id: string, action: ConnectionAction) => run(() => lease.source.act(id, action, lease.valid)),
      close: () => { current.listeners.delete(changed); current.refs--; current.collect(); },
    };
  }

  async shutdown() {
    this.stopped = true;
    this.sources.clear();
    await Promise.allSettled([...this.entries].map(entry => entry.close()));
    this.entries.clear();
  }
}

export class ClientInspections {
  private handles = new Map<string, Awaited<ReturnType<ConnectionInspections["acquire"]>>>();
  private closed = false;
  constructor(private pool: ConnectionInspections, private changed: (handle: string) => void) {}
  async open(scope: Scope) {
    const handle = randomUUID();
    const inspection = await this.pool.acquire(scope, () => this.changed(handle));
    if (this.closed) { inspection.close(); throw new Error("Client disconnected"); }
    this.handles.set(handle, inspection);
    return { handle };
  }
  get(handle: string) {
    const inspection = this.handles.get(handle);
    if (!inspection) throw new Error("Connection inspection expired");
    return inspection;
  }
  close(handle: string) {
    this.handles.get(handle)?.close();
    this.handles.delete(handle);
  }
  dispose() {
    this.closed = true;
    for (const handle of this.handles.keys()) this.close(handle);
  }
}
