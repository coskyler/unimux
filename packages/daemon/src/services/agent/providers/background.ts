import { randomUUID } from "node:crypto";
import { isBackgroundActive, type BackgroundWork } from "@unimux/daemon-protocol";

type WorkInput = Pick<BackgroundWork, "kind" | "title"> & Partial<Omit<BackgroundWork, "id" | "kind" | "title" | "startedAt" | "endedAt" | "canStop">>;
type Entry = { work: BackgroundWork; stop?: () => Promise<void> };

/** Runtime-local native identities and controls. Only safe, bounded projections leave the adapter. */
export class BackgroundWorkTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly emit?: (work: BackgroundWork) => void) {}

  get(key: string) { return this.entries.get(key)?.work; }
  active() { return [...this.entries.entries()].filter(([, entry]) => isBackgroundActive(entry.work)); }

  observe(key: string, input: WorkInput, stop?: () => Promise<void>, reactivation?: "restart" | "resume"): void {
    const previous = this.entries.get(key);
    const restart = reactivation === "restart";
    const resume = reactivation === "resume" && previous?.work.status === "unconfirmed";
    if (previous && !isBackgroundActive(previous.work) && !restart && !resume) {
      if (!input.status || input.status === "running" || input.status === "finishing") return;
    }
    const prior = restart && previous && !isBackgroundActive(previous.work) ? undefined : previous?.work;
    const status = input.status ?? prior?.status ?? "running";
    const work: BackgroundWork = {
      ...prior,
      id: prior?.id ?? randomUUID(),
      kind: input.kind,
      title: input.title,
      status,
      startedAt: prior?.startedAt ?? new Date().toISOString(),
      ...(input.originTurnId !== undefined && !prior?.originTurnId && { originTurnId: input.originTurnId }),
      ...(input.command !== undefined && { command: input.command }),
      ...(input.progress !== undefined && { progress: input.progress }),
    };
    delete work.canStop;
    if (isBackgroundActive(work)) {
      delete work.endedAt;
      if (stop && status === "running") work.canStop = true;
    } else work.endedAt = prior?.endedAt ?? new Date().toISOString();
    this.entries.set(key, { work, stop: work.canStop ? stop : undefined });
    if (JSON.stringify(prior) !== JSON.stringify(work)) {
      this.emit?.(work);
      for (const listener of this.listeners) listener();
    }
    // Retain bounded terminal tombstones so stale native events cannot recreate a task.
    if (this.entries.size > 2048) {
      const oldest = [...this.entries].find(([, entry]) => !isBackgroundActive(entry.work));
      if (oldest) this.entries.delete(oldest[0]);
    }
  }

  linkOrigin(key: string, turnId: string) {
    const entry = this.entries.get(key);
    if (!entry || entry.work.originTurnId) return;
    this.observe(key, { ...entry.work, originTurnId: turnId }, entry.stop);
  }

  settle(key: string, status: Exclude<BackgroundWork["status"], "running">, progress?: string) {
    const work = this.get(key);
    if (!work || !isBackgroundActive(work)) return;
    this.observe(key, { ...work, status, progress: progress ?? work.progress });
  }

  async stop(id: string): Promise<void> {
    const entry = [...this.entries.values()].find(entry => entry.work.id === id);
    if (!entry?.stop || entry.work.status !== "running") throw new Error("Background work is no longer available to stop");
    await entry.stop();
    // An RPC acknowledgement is not native completion. Keep the request pending
    // until the task's lifecycle/inventory confirms it is no longer running.
    const running = () => [...this.entries.values()].some(current => current.work.id === id && current.work.status === "running");
    if (!running()) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        this.listeners.delete(check);
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const check = () => { if (!running()) finish(); };
      const timer = setTimeout(() => finish(new Error("The provider has not confirmed that the background task stopped")), 15_000).unref();
      this.listeners.add(check);
      check();
    });
  }

  close() {
    for (const [key] of this.active()) this.settle(key, "unconfirmed");
  }
}
