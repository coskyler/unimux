import type { ActivityStatus } from "./activity.js";

/** A provider-owned task, independent of the lifetime of its launching turn. */
export type BackgroundKind = "subagent" | "command" | "monitor" | "workflow" | "other";
export interface BackgroundWork {
  id: string;
  kind: BackgroundKind;
  title: string;
  status: ActivityStatus | "finishing" | "exited";
  startedAt: string;
  endedAt?: string;
  command?: string;
  progress?: string;
  canStop?: true;
  awaited?: true;
  reportPending?: true;
  /** The owning foreground turn, when the adapter can positively correlate it. */
  originTurnId?: string;
}

export function isBackgroundActive(work: BackgroundWork): boolean {
  return work.status === "running" || work.status === "finishing";
}

export function holdsCompletion(work: BackgroundWork): boolean {
  return !!work.reportPending || isBackgroundActive(work) && (work.kind === "subagent" || work.kind === "workflow" || !!work.awaited);
}
