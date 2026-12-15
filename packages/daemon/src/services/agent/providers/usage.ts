import { randomUUID } from "node:crypto";
import { RpcError } from "../../../errors.js";
import { rpcError, type QuotaWindow, type UsageReport, type UsageReset } from "@unimux/daemon-protocol";
import type { ResetOffer, UsageObservation, UsageRead } from "./types.js";
import { QuotaAuth, QuotaRetry } from "./quota-http.js";

export const USAGE_POLL_MS = 5 * 60_000;
const USAGE_RETRY_MS = 60_000;
const SIGNAL_COOLDOWN_MS = 15_000;
type Listener = (windows: QuotaWindow[], details: Omit<UsageReport, "windows">) => void;

/** One quota snapshot and polling clock per provider across all watching windows. */
export class ProviderUsage {
  private readonly listeners = new Set<Listener>();
  private windows?: QuotaWindow[];
  private offers?: Map<string, ResetOffer>;
  private issue?: UsageReport["issue"];
  private retryAt = 0;
  private lastRead = 0;
  private nextRead = 0;
  private nextSignalAt = 0;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private resetting = false;
  private generation = 0;

  constructor(private readonly read?: () => Promise<UsageRead>) {}

  get busy() { return this.resetting; }

  dispose() {
    this.listeners.clear();
    this.invalidate();
  }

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
    return (observation: UsageObservation) => {
      if (generation !== this.generation) return;
      if (observation.type === "refresh") {
        // A burst of rejections across sessions needs only one account read.
        const now = Date.now();
        if (!this.read || this.pending || this.resetting || now < this.nextSignalAt) return;
        this.nextSignalAt = now + SIGNAL_COOLDOWN_MS;
        this.nextRead = now;
      } else {
        if (!observation.windows.length) return;
        this.publish([...(this.windows ?? []), ...observation.windows]);
      }
      this.schedule();
    };
  }

  invalidate() {
    this.generation++;
    this.pending = undefined;
    this.lastRead = this.nextRead = this.nextSignalAt = this.retryAt = 0;
    this.issue = undefined;
    this.offers = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.publish([]);
    this.schedule();
  }

  private details() {
    const resets: UsageReset[] = [];
    for (const [id, { redeem: _, groupKey: _key, ...offer }] of this.offers ?? []) {
      if (!offer.expiresAt || Date.parse(offer.expiresAt) > Date.now()) resets.push({ ...offer, id });
    }
    return {
      resets: this.offers ? resets : undefined,
      issue: this.issue,
      retryAt: this.retryAt || undefined,
      refreshing: this.resetting || !!this.pending,
    };
  }

  private publish(windows: QuotaWindow[]) {
    const latest = new Map(windows.map((w) => [JSON.stringify([w.bucket?.id, w.id]), w]));
    this.windows = [...latest.values()].sort(
      (a, b) => (a.bucket?.name ?? "").localeCompare(b.bucket?.name ?? "") || a.order - b.order,
    );
    const details = this.details();
    for (const listener of this.listeners) listener(this.windows, details);
  }

  private schedule() {
    if (!this.listeners.size || this.pending || this.resetting) return;
    clearTimeout(this.timer);
    let due = this.nextRead;
    // A provider may keep reporting the same reset after it has passed.
    for (const window of this.windows ?? []) {
      const reset = window.resetsAt && Date.parse(window.resetsAt);
      if (reset && reset > this.lastRead) due = Math.min(due, reset);
    }
    const delay = Math.max(due, this.retryAt) - Date.now();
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

  private collectOffers(offers: ResetOffer[]) {
    const groups = new Map<string, ResetOffer>();
    const now = Date.now();
    for (const offer of offers) {
      if (offer.expiresAt != null) {
        const expiry = Date.parse(offer.expiresAt);
        if (!(expiry > now)) continue;
        this.nextRead = Math.min(this.nextRead, expiry);
      }
      const available = offer.availableAt && Date.parse(offer.availableAt);
      if (available && available > now) this.nextRead = Math.min(this.nextRead, available);
      // A row must have one expiry and availability state, even for interchangeable grants.
      const { groupKey, expiresAt, earliestOnly, blockedReason, availableAt } = offer;
      const key = JSON.stringify({ groupKey, expiresAt, earliestOnly, blockedReason, availableAt });
      const group = groups.get(key);
      if (group) group.count += offer.count;
      else groups.set(key, { ...offer });
    }
    return new Map(Array.from(groups.values(), offer => [randomUUID(), offer] as const));
  }

  async reset(id: string) {
    const offer = this.offers?.get(id);
    if (!offer?.redeem || this.pending || this.resetting || (offer.expiresAt && Date.parse(offer.expiresAt) <= Date.now()))
      throw new RpcError(rpcError.conflict, "Usage changed. Refresh and select a current reset.");
    // Withdraw every previous offer before yielding so a second window cannot spend it.
    this.resetting = true;
    this.offers = undefined;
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
    this.lastRead = Date.now();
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
      this.issue = issue ?? (!windows?.length ? "unavailable" : undefined);
      if (issue !== "rateLimited") this.retryAt = 0;
      const now = Date.now();
      if (this.retryAt > now) this.nextRead = this.retryAt;
      else if (this.issue === "unavailable" || this.issue === "rateLimited") this.nextRead = now + USAGE_RETRY_MS;
      else this.nextRead = this.lastRead + USAGE_POLL_MS;
      this.offers = result && !Array.isArray(result) ? this.collectOffers(result.offers) : undefined;
      // Only a live patch received during this read outranks its matching window.
      const newer = (this.windows ?? []).filter((w) => !before?.includes(w));
      this.publish(windows?.length ? [...windows, ...newer] : (this.windows ?? []));
      this.schedule();
    };
    this.pending = run();
    if (this.windows && this.offers?.size) this.publish(this.windows);
    return this.pending;
  }
}
