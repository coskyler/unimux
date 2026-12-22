import { activityCategory, type ActivityUpdate, type ConversationItem } from "@unimux/daemon-protocol";
import type { SessionState } from "../../agentClient/session";

export type ActivityItem = Extract<ConversationItem, { type: "tool.updated" | "activity.updated" }>;
export type BackgroundItem = Extract<ConversationItem, { type: "background.updated" }>;
export type RequestItem = Extract<ConversationItem, { type: "request.opened" }>;
export type MessageItem = Extract<ConversationItem, { type: "message.user" | "message.assistant" }>;
export type OutcomeItem = Extract<ConversationItem, { type: "session.status" }>;

export interface WorkHeader {
  kind: "work";
  id: string;
  label: string;
  activity?: { id: string; fallbackLabel: string };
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
  isFolded(work: PageWork): boolean;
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

// These records can affect a heading or the composer without creating a row.
function hasItemRow(item: ConversationItem) {
  if (item.type === "session.status") return item.outcome === "failed" || !!item.error;
  return !isPendingQuestion(item);
}

/** Media results stay visible even when their activity is folded. */
export function mediaOutput(item: ConversationItem) {
  return isActivity(item) && (item.category === "image" || item.category === "media") && item.attachments?.length
    ? item.attachments : undefined;
}

type WorkKind = "inline" | "progress" | "detail";
export type PageWork = ReadonlyMap<string, WorkKind>;

function workKind(item: ConversationItem): WorkKind | undefined {
  if (isActivity(item)) {
    if (mediaOutput(item)) return "inline";
    return item.category === "plan" ? "progress" : "detail";
  }
  if (item.type === "message.assistant" && !item.attachments?.length) {
    if (item.superseded) return "detail";
    if (item.phase === "commentary") return "progress";
  }
  if (item.type === "request.opened" && !isPendingQuestion(item)) return item.resolution ? "detail" : "inline";
  if (item.type === "background.updated") return "detail";
}

// Keep the strongest visibility requirement per turn, never the current fold state.
export function summarizePageWork(items: readonly ConversationItem[], previous?: PageWork): PageWork | undefined {
  const work = new Map(previous);
  for (const item of items) {
    if (!hasItemRow(item)) continue;
    const turnId = itemTurn(item);
    const kind = workKind(item);
    if (!turnId || !kind || kind === "inline") return;
    const id = `work:${turnId}`;
    if (kind === "progress" || !work.has(id)) work.set(id, kind);
  }
  return work;
}

// A turn may start on one page and finish on another. Keep its small
// status record available to the heading without retaining error bodies.
export function pageOutcomes(items: readonly ConversationItem[]) {
  return items.flatMap(item => {
    if (item.type !== "session.status" || !item.outcome) return [];
    const { error: _error, ...marker } = item;
    return [marker];
  });
}

function isAnswer(item: Extract<MessageItem, {type:"message.assistant"}>) {
  return item.phase !== "commentary" && item.phase !== "partial" && !item.interrupted;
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
    case "image": return running ? "Generating image" : activity.status === "completed" ? "Generated image" : "Image generation";
    case "media": return running ? "Saving media" : "Media";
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
type Anchor = Pick<ConversationItem, "id" | "sequence">;
interface TurnFacts {
  userAt?: string;
  work?: Anchor;
  answer?: Anchor & { final: boolean };
  outcome?: Pick<OutcomeItem, "id" | "sequence" | "at" | "startedAt" | "outcome">;
  hasActivity?: boolean;
  hasResponse?: boolean;
  awaiting?: "approval" | "input";
  running?: Anchor & { revision: number; label: string };
  streaming?: { sequence: number; commentary: boolean };
}

export function collectTurnFacts(items: readonly ConversationItem[], turns = new Map<string, TurnFacts>()) {
  for (const item of items) {
    const turnId = itemTurn(item);
    if (!turnId) continue;
    let turn = turns.get(turnId);
    if (!turn) turns.set(turnId, turn = {});
    const {id, sequence} = item;
    if (!turn.work && workKind(item)) turn.work = {id, sequence};
    if (item.type === "message.user") turn.userAt ??= item.at;
    if (item.type === "session.status" && item.outcome) {
      turn.outcome = {id, sequence, at: item.at, startedAt: item.startedAt, outcome: item.outcome};
    }
    if (item.type === "message.assistant" && isAnswer(item)) {
      // A reply can anchor the heading before its phase is known. Async finals
      // are interim messages within a continuing turn.
      const final = item.phase === "final" && item.delivery !== "async";
      if (!turn.answer || (!turn.answer.final && final)) turn.answer = { id, sequence, final };
    } else if (isActivity(item) || item.type === "message.user" || item.type === "message.assistant" ||
        item.type === "request.opened" && item.request.responseMode !== "message") turn.answer = undefined;
    if (item.type === "message.assistant") {
      turn.hasResponse = true;
      if (item.streaming) turn.streaming = {sequence, commentary: item.phase === "commentary"};
    }
    if (item.type === "request.opened" && !item.resolution && item.request.responseMode !== "message") {
      if (item.request.kind === "approval") turn.awaiting = "approval";
      else turn.awaiting ??= "input";
    }
    if (isActivity(item)) {
      turn.hasActivity = true;
      if (item.status === "running" && (!turn.running || item.revision > turn.running.revision)) {
        turn.running = {id, sequence, revision: item.revision, label: activityLabel(item)};
      }
    }
  }
  return turns;
}
const EMPTY_ITEMS: readonly ConversationItem[] = [];

function turnHeader(data: SessionState | undefined, turnId: string, turn: TurnFacts, flags: Flags): Pick<WorkHeader, "label" | "activity" | "startedAt" | "ticking" | "working"> {
  const active = data?.session.turnId === turnId;
  const startedAt = turn.outcome?.startedAt ?? (active ? data?.activeTurn?.startedAt : undefined) ?? turn.userAt;
  const outcome = turn.outcome?.outcome;
  const duration = turn.outcome && elapsedLabel(outcome === "completed" ? startedAt : turn.outcome.startedAt, turn.outcome.at);
  if (outcome === "failed" || outcome === "interrupted") return { label: (outcome === "failed" ? "Failed" : "Stopped") + (duration ? " after " + duration : "") };
  if (outcome === "completed") return { label: duration ? `Worked for ${duration}` : "Worked" };
  if (!active) return { label: "Activity" };
  if (!flags.live) return { label: "Reconnecting to agent", startedAt };
  if (data?.settlementPending) return { label: "Saving turn", working: true, startedAt };
  if (flags.stopping || data?.activeTurn?.phase === "stopping") return { label: "Stopping", working: true, startedAt };
  if (turn.awaiting || data?.session.status === "waiting") return {
    label: turn.awaiting === "approval" ? "Awaiting approval" : "Awaiting input", startedAt, ticking: true,
  };
  const {running, streaming} = turn;
  const label = streaming ? streaming.commentary ? "Thinking" : "Responding" :
    data?.activeTurn?.phase === "starting" && !turn.hasActivity ? "Starting agent" : "Working";
  const live = { startedAt, ticking: true, working: true };
  if (running && (!streaming || running.sequence > streaming.sequence)) {
    return { ...live, label: running.label, activity: { id: running.id, fallbackLabel: label } };
  }
  return { ...live, label };
}

/** Fold visibility, never chronology. A request's opening item remains its
 * only historical timeline position. Pending questions live in the composer. */
export function projectTimeline(data: SessionState | undefined, expanded: ReadonlySet<string>, flags: Flags, facts = collectTurnFacts(data?.items ?? EMPTY_ITEMS)): Timeline {
  const items = data?.items ?? EMPTY_ITEMS;
  const activeId = data?.session.turnId;
  const activeTurn = activeId ? facts.get(activeId) : undefined;
  const progressId = activeId && !activeTurn?.outcome && !activeTurn?.answer?.final ? `work:${activeId}` : undefined;
  function showsWork(id: string, kind: WorkKind) {
    return expanded.has(id) || kind === "inline" || (kind === "progress" && id === progressId);
  }

  function isFolded(work: PageWork) {
    for (const [id, kind] of work) if (showsWork(id, kind)) return false;
    return true;
  }

  const turns = new Set<string>();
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
    turns.add(turnId);
  }
  const entries: TimelineEntry[] = [];
  const hiddenHosts = new Map<string, string>();
  const headers = new Map<string, WorkHeader>();
  const trailing: WorkHeader[] = [];
  if (data?.session.turnId) turns.add(data.session.turnId);
  for (const turnId of turns) {
    const turn = facts.get(turnId) ?? {};
    const active = data?.session.turnId === turnId;
    if (!turn.work && !turn.outcome && !active) continue;
    if (turn.outcome?.outcome === "completed" && !turn.work && !turn.hasResponse && !turn.hasActivity) continue;
    const id = `work:${turnId}`;
    const anchor = turn.work ?? turn.answer ?? turn.outcome;
    const header: WorkHeader = {kind:"work", id, sequence:anchor?.sequence ?? Number.MAX_SAFE_INTEGER, expandable:!!turn.work, expanded:expanded.has(id),
      ...turnHeader(data,turnId,turn,flags)};
    if (anchor) headers.set(anchor.id,header);
    else if (active) trailing.push(header);
  }
  for (const item of items) {
    const header = headers.get(item.id);
    if (header) entries.push(header);
    if (!hasItemRow(item)) continue;
    const turnId = itemTurn(item);
    let nested = false;
    const kind = workKind(item);
    if (turnId && kind) {
      const id = `work:${turnId}`;
      nested = expanded.has(id);
      if (!showsWork(id, kind)) {
        hiddenHosts.set(item.id, id);
        continue;
      }
    }
    entries.push({kind:"item",id:item.id,item,nested,blocked:blockedIds.has(item.id)});
  }
  entries.push(...trailing);
  if (!data?.session.turnId && flags.sending) entries.push({kind:"work",id:"sending",sequence:Number.MAX_SAFE_INTEGER,label:"Sending",working:true,expandable:false,expanded:false});
  return { entries, hiddenHosts, pendingIds, isFolded };
}
