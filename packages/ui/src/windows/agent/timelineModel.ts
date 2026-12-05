import { activityCategory, type ActivityUpdate, type ConversationItem } from "@unimux/agent-protocol";
import type { SessionState } from "../../agentClient/session";

export type ActivityItem = Extract<ConversationItem, { type: "tool.updated" | "activity.updated" }>;
export type BackgroundItem = Extract<ConversationItem, { type: "background.updated" }>;
export type RequestItem = Extract<ConversationItem, { type: "request.opened" }>;
export type MessageItem = Extract<ConversationItem, { type: "message.user" | "message.assistant" }>;
type OutcomeItem = Extract<ConversationItem, { type: "session.status" }>;

export interface WorkHeader {
  kind: "work";
  id: string;
  label: string;
  sequence: number;
  startedAt?: string;
  ticking?: boolean;
  working?: boolean;
  expandable: boolean;
  expanded: boolean;
}

export interface ItemEntry {
  kind: "item";
  id: string;
  item: ConversationItem;
  /** Visual nesting is only applied when the disclosure is open. */
  nested?: boolean;
  blocked?: boolean;
}
export type TimelineEntry = WorkHeader | ItemEntry;
export interface Timeline {
  entries: TimelineEntry[];
  hiddenHosts: ReadonlyMap<string, string>;
  pendingIds: string[];
}

export function isActivity(item: ConversationItem): item is ActivityItem {
  return item.type === "tool.updated" || item.type === "activity.updated";
}

export function itemTurn(item: ConversationItem): string | null {
  return item.type === "request.opened" ? item.request.turnId : item.turnId;
}

function isPendingQuestion(item: ConversationItem): boolean {
  return item.type === "request.opened" && item.request.kind === "question" && !item.resolution;
}

function isWork(item: ConversationItem): boolean {
  return item.type === "background.updated" || isActivity(item) && item.category !== "image" && item.category !== "media" ||
    item.type === "request.opened" && !isPendingQuestion(item) ||
    item.type === "message.assistant" && item.phase === "commentary" && !item.attachments?.length;
}

function isAnswer(item: ConversationItem): item is Extract<MessageItem, {type:"message.assistant"}> {
  return item.type === "message.assistant" && item.phase !== "commentary" && item.phase !== "partial" && !item.interrupted;
}

/** Only a trailing response can end work. Explicit partial answers remain in place. */
function finalResponse(items: readonly ConversationItem[]): Extract<MessageItem,{type:"message.assistant"}> | undefined {
  const relevant = items.filter(item => isActivity(item) || item.type === "message.user" || item.type === "message.assistant" ||
    item.type === "request.opened" && item.request.responseMode !== "message");
  if (!relevant.length || !isAnswer(relevant.at(-1)!)) return;
  const tail = relevant.slice(relevant.findLastIndex(item => !isAnswer(item)) + 1).filter(isAnswer);
  return tail.find(item => item.phase === "final") ?? tail[0];
}

export function elapsedLabel(startedAt: string | undefined, endedAt: string | number): string | undefined {
  if (!startedAt) return;
  const start = Date.parse(startedAt), end = typeof endedAt === "number" ? endedAt : Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), rest = seconds % 60;
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${rest}s` : `${seconds}s`;
}

function leaf(path: string) { return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path; }
function fileTarget(activity: ActivityUpdate, fallback: string) {
  const paths = [...new Set(activity.paths ?? [])];
  return paths.length > 1 ? `${paths.length} files` : paths[0] ? leaf(paths[0]) : activity.target ? leaf(activity.target) : fallback;
}

export function activityLabel(activity: ActivityUpdate): string {
  const running = activity.status === "running";
  switch (activityCategory(activity)) {
    case "image": case "media": return running ? "Saving media" : "Media";
    case "reasoning": return running ? "Thinking" : "Reasoning";
    case "plan": return activity.steps ? "Task plan" : activity.name;
    case "compaction": return running ? "Compacting context" : "Context compaction";
    case "read": return `${running ? "Reading" : "Read"} ${fileTarget(activity, "files")}`;
    case "edit": return `${running ? "Editing" : "Edited"} ${fileTarget(activity, "files")}`;
    case "list": return running ? "Listing files" : "Listed files";
    case "search": return running ? "Searching the codebase" : "Searched the codebase";
    case "webSearch": return running ? "Searching the web" : "Searched the web";
    case "command": return running ? "Running command" : "Ran command";
    case "mcp": return `${running ? "Calling" : "Called"} ${activity.target ?? activity.name}`;
    case "subagent": return running ? activity.progress ? `Subagent: ${activity.progress}` : `Working with ${activity.target ?? "subagent"}` : "Subagent work";
    default: return running ? `Running ${activity.name}` : activity.name;
  }
}

type Flags = { live: boolean; stopping: boolean; sending: boolean };
type Turn = { items: ConversationItem[]; work: ConversationItem[]; outcome?: OutcomeItem };
const EMPTY_ITEMS: readonly ConversationItem[] = [];

function turnHeader(data: SessionState | undefined, turnId: string, turn: Turn, answer: MessageItem | undefined, flags: Flags): Pick<WorkHeader, "label" | "startedAt" | "ticking" | "working"> {
  const active = data?.session.turnId === turnId;
  const startedAt = turn.outcome?.startedAt ?? (active ? data?.activeTurn?.startedAt : undefined) ??
    turn.items.find(item => item.type === "message.user")?.at;
  const outcome = turn.outcome?.outcome;
  const end = outcome && outcome !== "completed" ? turn.outcome?.at : answer?.at ?? turn.outcome?.at;
  const duration = end ? elapsedLabel(outcome && outcome !== "completed" ? turn.outcome?.startedAt : startedAt, end) : undefined;
  if (outcome === "failed" || outcome === "interrupted") return { label: (outcome === "failed" ? "Failed" : "Stopped") + (duration ? " after " + duration : "") };
  if (outcome === "completed") return { label: duration ? `Worked for ${duration}` : "Worked" };
  if (!active) return { label: "Activity" };
  const liveRequests = turn.items.filter((item): item is RequestItem => item.type === "request.opened" && !item.resolution && item.request.responseMode !== "message");
  if (!flags.live) return { label: "Reconnecting to agent", startedAt };
  if (data?.settlementPending) return { label: "Saving turn", working: true, startedAt };
  if (flags.stopping || data?.activeTurn?.phase === "stopping") return { label: "Stopping", working: true, startedAt };
  if (liveRequests.length || data?.session.status === "waiting") return {
    label: liveRequests.some(item => item.request.kind === "approval") ? "Awaiting approval" : "Awaiting input", startedAt, ticking: true,
  };
  if (answer) return { label: duration ? `Worked for ${duration}` : "Worked" };
  const running = turn.items.reduce<ActivityItem | undefined>((latest, item) =>
    isActivity(item) && item.status === "running" && (!latest || item.revision > latest.revision) ? item : latest, undefined);
  const streaming = turn.items.findLast(item => item.type === "message.assistant" && item.streaming);
  const label = running && (!streaming || running.sequence > streaming.sequence) ? activityLabel(running) :
    streaming?.type === "message.assistant" ? streaming.phase === "commentary" ? "Thinking" : "Responding" :
    data?.activeTurn?.phase === "starting" && !turn.items.some(isActivity) ? "Starting agent" : "Working";
  return { label, startedAt, ticking: true, working: true };
}

/** Fold visibility, never chronology. A request's opening item remains its
 * only historical timeline position. Pending questions live in the composer. */
export function projectTimeline(data: SessionState | undefined, expanded: ReadonlySet<string>, flags: Flags): Timeline {
  const items = data?.items ?? EMPTY_ITEMS;
  const turns = new Map<string, Turn>();
  const pendingIds: string[] = [];
  const blockedIds = new Set<string>();
  for (const item of items) {
    if (item.type === "request.opened" && !item.resolution) {
      if (!isPendingQuestion(item)) pendingIds.push(item.id);
      const request = item.request;
      if (request.kind === "approval" && request.turnId && request.itemId) blockedIds.add(`activity:${request.turnId}:${request.itemId}`);
    }
    const turnId = itemTurn(item);
    if (!turnId) continue;
    let turn = turns.get(turnId);
    if (!turn) turns.set(turnId, turn = { items: [], work: [] });
    turn.items.push(item);
    if (isWork(item)) turn.work.push(item);
    if (item.type === "session.status" && item.outcome) turn.outcome = item;
  }
  const entries: TimelineEntry[] = [];
  const hiddenHosts = new Map<string, string>();
  const headers = new Map<string, WorkHeader>();
  const nestedIds = new Set<string>();
  const trailing: WorkHeader[] = [];
  if (data?.session.turnId && !turns.has(data.session.turnId)) turns.set(data.session.turnId, {items:[],work:[]});
  for (const [turnId, turn] of turns) {
    const active = data?.session.turnId === turnId;
    if (!turn.work.length && !turn.outcome && !active) continue;
    if (turn.outcome?.outcome === "completed" && !turn.work.length &&
      !turn.items.some(item=>item.type === "message.assistant" || isActivity(item))) continue;
    const id = `work:${turnId}`;
    const answer = finalResponse(turn.items);
    const header: WorkHeader = {kind:"work", id, sequence:(turn.work[0] ?? answer ?? turn.outcome)?.sequence ?? Number.MAX_SAFE_INTEGER, expandable:turn.work.length > 0, expanded:expanded.has(id),
      ...turnHeader(data,turnId,turn,answer,flags)};
    const anchor = turn.work[0] ?? answer ?? turn.outcome;
    if (anchor) headers.set(anchor.id,header);
    else if (active) trailing.push(header);
    const liveWork = !!active && !turn.outcome && !answer;
    for (const item of turn.work) {
      if (header.expanded) nestedIds.add(item.id);
      const essential = item.type === "request.opened" && !item.resolution ||
        liveWork && (item.type === "message.assistant" || isActivity(item) && item.category === "plan");
      if (!header.expanded && !essential) hiddenHosts.set(item.id,id);
    }
  }
  for (const item of items) {
    const header = headers.get(item.id);
    if (header) entries.push(header);
    if (hiddenHosts.has(item.id) || isPendingQuestion(item)) continue;
    if (item.type === "session.status" && !(item.outcome === "failed" || item.error)) continue;
    entries.push({kind:"item",id:item.id,item,nested:nestedIds.has(item.id),blocked:blockedIds.has(item.id)});
  }
  entries.push(...trailing);
  if (!data?.session.turnId && flags.sending) entries.push({kind:"work",id:"sending",sequence:Number.MAX_SAFE_INTEGER,label:"Sending",working:true,expandable:false,expanded:false});
  return {entries,hiddenHosts,pendingIds};
}
