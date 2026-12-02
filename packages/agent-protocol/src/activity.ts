import type { Attachment } from "./messages.js";
import type { ApprovalFileChange } from "./approval.js";
/** Shared native activity facts. Adapters identify the kind; clients own presentation. */
export type ToolCategory = "read" | "list" | "search" | "edit" | "command" | "webSearch" | "mcp" | "subagent" | "plan" | "tool" | "image" | "media";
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

export function activityCategory(activity: ActivityUpdate): ActivityCategory {
  return activity.category ?? "tool";
}

/** Merge native facts without discarding content. Presentation/transport projections
 * are separate from the durable record. */
export function mergeActivity(previous: ActivityUpdate | undefined, update: ActivityUpdate): ActivityUpdate {
  const defined = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
  return { ...(previous?.type === update.type ? previous : undefined), ...defined } as ActivityUpdate;
}

export function appendActivityDelta(activity: ActivityUpdate, delta: ActivityDelta): ActivityUpdate {
  return mergeActivity(activity, { ...activity, [delta.channel]: (activity[delta.channel] ?? "") + delta.delta, ...(delta.truncated && { truncated: true }) });
}
