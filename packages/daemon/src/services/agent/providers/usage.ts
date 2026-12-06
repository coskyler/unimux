import type { QuotaWindow } from "@unimux/daemon-protocol";
import { QuotaRetry } from "./quota-http.js";

export const USAGE_POLL_MS = 5 * 60_000;
type Listener = (windows: QuotaWindow[]) => void;

/** One quota snapshot and one polling clock per provider across all watching windows. */
export class ProviderUsage {
  private readonly listeners = new Set<Listener>();
  private windows?: QuotaWindow[];
  private nextRead = 0;
  private timer?: NodeJS.Timeout;
  private reading = false;
  private generation = 0;

  constructor(private readonly read?: () => Promise<QuotaWindow[] | undefined>) {}

  watch(listener: Listener) {
    this.listeners.add(listener);
    if (this.windows) listener(this.windows);
    this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
  }

  // A runtime that survives a change of login must not publish into the next account.
  observer(): Listener {
    const generation = this.generation;
    return updates => {
      if (!updates.length || generation !== this.generation) return;
      this.publish([...(this.windows ?? []), ...updates]);
    };
  }

  invalidate() {
    this.generation++;
    this.reading = false;
    this.nextRead = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.publish([]);
    this.schedule();
  }

  private publish(windows: QuotaWindow[]) {
    const latest = new Map(windows.map(w => [JSON.stringify([w.bucket?.id, w.label]), w]));
    this.windows = [...latest.values()].sort((a, b) => (a.bucket?.name ?? "").localeCompare(b.bucket?.name ?? "") || a.label.localeCompare(b.label));
    for (const listener of this.listeners) listener(this.windows);
  }

  private schedule() {
    if (!this.listeners.size || this.reading || this.timer) return;
    const delay = this.nextRead - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, Math.min(delay, 2_147_483_647)).unref();
      return;
    }
    void this.refresh();
  }

  private async refresh() {
    this.reading = true;
    const before = this.windows;
    const generation = this.generation;
    this.nextRead = Date.now() + USAGE_POLL_MS;
    try {
      const result = await this.read?.();
      if (generation !== this.generation) return;
      if (!result) {
        if (!this.windows) this.publish([]);
        return;
      }
      // A live patch received during the HTTP read wins for its window only.
      const newer = (this.windows ?? []).filter(w => !before?.includes(w));
      this.publish([...result, ...newer]);
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof QuotaRetry) this.nextRead = Math.max(this.nextRead, error.at);
      if (!this.windows) this.publish([]);
    } finally {
      if (generation === this.generation) {
        this.reading = false;
        this.schedule();
      }
    }
  }
}
