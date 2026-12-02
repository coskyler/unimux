import type { Attachment } from "./messages.js";
import type { ApprovalFileChange } from "./approval.js";
/** Shared native activity facts. Adapters identify the kind; clients own presentation. */
export type ToolCategory = "read" | "list" | "search" | "edit" | "command" | "webSearch" | "mcp" | "subagent" | "plan" | "tool" | "image";
export type ActivityCategory = ToolCategory | "reasoning" | "compaction";
export type ActivityStatus = "running" | "completed" | "failed" | "interrupted" | "unconfirmed";
export interface PlanStep {
  text: string;
  status: "pending" | "running" | "completed";
}

interface ActivityFields {
  itemId: string;
  name: string;
  status: ActivityStatus;
  target?: string;
  paths?: string[];
  fileChanges?: ApprovalFileChange[];
  attachments?: Attachment[];
  detail?: string;
  output?: string;
  progress?: string;
  steps?: PlanStep[];
  truncated?: true;
  startSequence?: number;
  startedAt?: string;
}

/** Tool calls retain their own wire event and share the activity lifecycle with other progress. */
export interface ToolUpdate extends ActivityFields {
  type: "tool.updated";
  category?: ToolCategory;
}
export interface ProgressUpdate extends ActivityFields {
  type: "activity.updated";
  category: "reasoning" | "plan" | "compaction";
}
export type ActivityUpdate = ToolUpdate | ProgressUpdate;
export interface ActivityDelta {
  type: "activity.delta";
  itemId: string;
  channel: "detail" | "output";
  delta: string;
  truncated?: true;
}

export interface ActiveTurnView {
  id: string;
  startedAt: string;
  phase: "starting" | "running" | "stopping";
}

export const MAX_ACTIVITY_DETAIL_CHARS = 4096;
export const MAX_ACTIVITY_OUTPUT_CHARS = 8192;

export function activityCategory(activity: ActivityUpdate): ActivityCategory {
  return activity.category ?? "tool";
}

/** Persist bounded snapshots and stream only the new text, using the same merge on both sides. */
export function mergeActivity(previous: ActivityUpdate | undefined, update: ActivityUpdate): ActivityUpdate {
  const defined = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
  const next = { ...(previous?.type === update.type ? previous : undefined), ...defined } as ActivityUpdate;
  for (const [field, limit] of [["detail", MAX_ACTIVITY_DETAIL_CHARS], ["output", MAX_ACTIVITY_OUTPUT_CHARS]] as const) {
    const text = next[field];
    if (text !== undefined && text.length > limit) {
      next[field] = field === "output" ? text.slice(-limit) : text.slice(0, limit);
      next.truncated = true;
    }
  }
  next.name = next.name.slice(0, 256);
  if (next.target !== undefined) next.target = next.target.slice(0, 512);
  if (next.progress !== undefined) next.progress = next.progress.slice(0, 512);
  if (next.paths) {
    if (next.paths.length > 32 || next.paths.some(path => path.length > 512)) next.truncated = true;
    next.paths = next.paths.slice(0, 32).map(path => path.slice(0, 512));
  }
  if (next.fileChanges) {
    if (next.fileChanges.length > 32 || next.fileChanges.some(change=>change.path.length > 1024 || (change.movePath?.length ?? 0) > 1024)) next.truncated = true;
    let remaining = 48 * 1024;
    next.fileChanges = next.fileChanges.slice(0,32).map(change => {
      const diff = change.diff.slice(0,Math.max(0,remaining));
      remaining -= diff.length;
      if (diff.length !== change.diff.length) next.truncated = true;
      return {...change,path:change.path.slice(0,1024),movePath:change.movePath?.slice(0,1024),diff};
    });
  }
  if (next.steps) {
    if (next.steps.length > 32 || next.steps.some(step => step.text.length > 512)) next.truncated = true;
    next.steps = next.steps.slice(0, 32).map(step => ({ ...step, text: step.text.slice(0, 512) }));
  }
  return next;
}

export function appendActivityDelta(activity: ActivityUpdate, delta: ActivityDelta): ActivityUpdate {
  return mergeActivity(activity, { ...activity, [delta.channel]: (activity[delta.channel] ?? "") + delta.delta, ...(delta.truncated && { truncated: true }) });
}

/** Bound the outgoing event as well as the accumulated snapshot. */
export function boundActivityDelta(activity: ActivityUpdate, update: ActivityDelta): ActivityDelta {
  const room = update.channel === "detail" ? Math.max(0, MAX_ACTIVITY_DETAIL_CHARS - (activity.detail?.length ?? 0)) : MAX_ACTIVITY_OUTPUT_CHARS;
  if (update.delta.length <= room) return update;
  const delta = update.channel === "detail" ? update.delta.slice(0, room) : update.delta.slice(-room);
  return { ...update, delta, truncated: true };
}
