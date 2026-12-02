import type { ActivityStatus } from "./activity.js";

/** A provider-owned task, independent of the lifetime of its launching turn. */
export type BackgroundKind = "subagent" | "command" | "monitor" | "workflow" | "other";
export interface BackgroundWork {
  id: string;
  kind: BackgroundKind;
  title: string;
  status: ActivityStatus | "finishing";
  startedAt: string;
  endedAt?: string;
  command?: string;
  progress?: string;
  canStop?: true;
  /** The owning foreground turn, when the adapter can positively correlate it. */
  originTurnId?: string;
}

export function isBackgroundActive(work: BackgroundWork): boolean {
  return work.status === "running" || work.status === "finishing";
}
