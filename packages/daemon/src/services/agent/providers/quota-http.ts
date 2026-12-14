import { readFile } from "node:fs/promises";
import type { QuotaWindow } from "@unimux/daemon-protocol";

export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export async function loginFile(path: string) {
  try { return fields(JSON.parse(await readFile(path, "utf8"))); }
  catch { return {}; }
}

export class QuotaAuth extends Error {}

export class QuotaRetry extends Error {
  constructor(readonly at: number) { super("Quota endpoint requested a later refresh"); }
}

export async function quotaJson(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers: { Accept: "application/json", ...headers },
    redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (response.status === 401) throw new QuotaAuth();
  if (response.status === 429) {
    const retry = response.headers.get("retry-after");
    const at = retry && (/^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry));
    throw new QuotaRetry(typeof at === "number" && Number.isFinite(at) ? at : Date.now()+60_000);
  }
  if (!response.ok) throw new Error("Quota endpoint unavailable");
  return fields(await response.json());
}

export function quotaWindow(
  period: Pick<QuotaWindow, "id" | "label" | "shortLabel" | "order">,
  used: unknown, reset: unknown, bucket?: QuotaWindow["bucket"],
): QuotaWindow[] {
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return [];
  const date = typeof reset === "number" ? new Date(reset * 1000) : typeof reset === "string" ? new Date(reset) : undefined;
  return [{ ...period, ...(bucket && { bucket }), used: Math.min(100, used),
    ...(date && Number.isFinite(date.getTime()) && { resetsAt: date.toISOString() }) }];
}
