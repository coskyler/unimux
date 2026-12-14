import { randomUUID } from "node:crypto";
import { RpcError } from "../../../errors.js";
import { rpcError, type QuotaWindow, type UsageReport, type UsageReset } from "@unimux/daemon-protocol";
import type { ResetOffer, UsageRead } from "./types.js";
import { QuotaAuth, QuotaRetry } from "./quota-http.js";

export const USAGE_POLL_MS = 5 * 60_000;
type Listener = (windows: QuotaWindow[], details: Omit<UsageReport, "windows">) => void;

/** One quota snapshot and polling clock per provider across all watching windows. */
export class ProviderUsage {
  private readonly listeners = new Set<Listener>();
  private windows?: QuotaWindow[];
  private offers = new Map<string, ResetOffer>();
  private issue?: UsageReport["issue"];
  private retryAt = 0;
  private nextRead = 0;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private resetting = false;
  private generation = 0;

  constructor(private readonly read?: () => Promise<UsageRead>) {}

  watch(listener: Listener) {
    this.listeners.add(listener);
    if (this.windows) listener(this.windows, this.details());
    this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    };
  }

  observer() {
    const generation = this.generation;
    return (updates: QuotaWindow[]) => {
      if (!updates.length || generation !== this.generation) return;
      this.publish([...(this.windows ?? []), ...updates]);
    };
  }

  invalidate() {
    this.generation++;
    this.pending = undefined;
    this.nextRead = this.retryAt = 0;
    this.issue = undefined;
    this.offers.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.publish([]);
    this.schedule();
  }

  private details() {
    const resets: UsageReset[] = [];
    for (const [id, { redeem: _, ...offer }] of this.offers) {
      if (!offer.expiresAt || Date.parse(offer.expiresAt) > Date.now()) resets.push({ ...offer, id });
    }
    return {
      resets,
      issue: this.issue,
      retryAt: this.retryAt || undefined,
      refreshing: this.resetting || !!this.pending,
    };
  }

  private publish(windows: QuotaWindow[]) {
    const latest = new Map(windows.map((w) => [JSON.stringify([w.bucket?.id, w.label]), w]));
    this.windows = [...latest.values()].sort(
      (a, b) => (a.bucket?.name ?? "").localeCompare(b.bucket?.name ?? "") || a.label.localeCompare(b.label),
    );
    const details = this.details();
    for (const listener of this.listeners) listener(this.windows, details);
  }

  private schedule() {
    if (!this.listeners.size || this.pending || this.timer || this.resetting) return;
    const delay = Math.max(this.nextRead, this.retryAt) - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          this.schedule();
        },
        Math.min(delay, 2_147_483_647),
      ).unref();
    } else void this.refresh();
  }

  async reset(id: string) {
    const offer = this.offers.get(id);
    if (!offer || this.pending || this.resetting || (offer.expiresAt && Date.parse(offer.expiresAt) <= Date.now()))
      throw new RpcError(rpcError.conflict, "Usage changed. Refresh and select a current reset.");
    // Withdraw every previous offer before yielding so a second window cannot spend it.
    this.resetting = true;
    this.offers.clear();
    this.publish(this.windows ?? []);
    try {
      return await offer.redeem(id);
    } catch {
      throw new RpcError(
        rpcError.unavailable,
        "Reset could not be confirmed. Check the latest usage before trying again.",
      );
    } finally {
      this.resetting = false;
      await this.refresh();
    }
  }

  refresh() {
    if (this.pending) return this.pending;
    if (this.resetting || this.retryAt > Date.now()) return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.nextRead = Date.now() + USAGE_POLL_MS;
    const generation = this.generation;
    const before = this.windows;
    const run = async () => {
      let result: UsageRead;
      let issue: UsageReport["issue"];
      try {
        result = await this.read?.();
        if (!result) issue = "unsupported";
      } catch (error) {
        // A reader may throw before returning a promise.
        await Promise.resolve();
        if (generation !== this.generation) return;
        if (error instanceof QuotaRetry) {
          this.retryAt = error.at;
          issue = "rateLimited";
        } else issue = error instanceof QuotaAuth ? "auth" : "unavailable";
      }
      if (generation !== this.generation) return;
      this.pending = undefined;
      const windows = Array.isArray(result) ? result : result?.windows;
      this.offers.clear();
      if (result && !Array.isArray(result)) for (const offer of result.offers) {
        if (offer.expiresAt) {
          const expiry = Date.parse(offer.expiresAt);
          if (!(expiry > Date.now())) continue;
          this.nextRead = Math.min(this.nextRead, expiry);
        }
        this.offers.set(randomUUID(), offer);
      }
      this.issue = issue ?? (!windows?.length && !this.offers.size ? "unavailable" : undefined);
      if (issue !== "rateLimited") this.retryAt = 0;
      // Only a live patch received during this read outranks its matching window.
      const newer = (this.windows ?? []).filter((w) => !before?.includes(w));
      this.publish(windows?.length ? [...windows, ...newer] : (this.windows ?? []));
      this.schedule();
    };
    this.pending = run();
    if (this.windows && this.offers.size) this.publish(this.windows);
    return this.pending;
  }
}
