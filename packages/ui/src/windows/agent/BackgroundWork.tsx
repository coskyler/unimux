import { ChevronDown, LoaderCircle, Radio, Terminal, Users, Workflow, type LucideIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { isBackgroundActive, type BackgroundKind, type BackgroundWork, type ConversationItem } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";
import { errorText } from "../../agentClient/client";
import { Button } from "../../design/Button";
import { above } from "../../design/ChoicePicker";
import { PopupSurface, type PopupAnchor } from "../../design/PopupMenu";
import { elapsedLabel, type BackgroundItem } from "./timelineModel";
import { Elapsed } from "./WorkDisclosure";
import { WorkRow } from "./WorkRow";

const icons: Record<BackgroundKind, LucideIcon> = { subagent: Users, command: Terminal, monitor: Radio, workflow: Workflow, other: Workflow };
const statuses: Record<BackgroundWork["status"], string> = {
  running: "Running", finishing: "Finishing", completed: "Completed", failed: "Failed",
  exited: "Exited", interrupted: "Stopped", unconfirmed: "Completion unconfirmed",
};
const names: Record<BackgroundKind, string> = { subagent: "Subagent", command: "Command", monitor: "Monitor", workflow: "Workflow", other: "Task" };

function WorkDetails({ work }: { work: BackgroundWork }) {
  return <>
    {work.command && <pre className="agent-work-block scroll-y" data-selectable>{work.command}</pre>}
    {work.progress && work.progress !== work.title && <p className="agent-muted" data-selectable>{work.progress}</p>}
  </>;
}

export const BackgroundHistoryRow = memo(function BackgroundHistoryRow({ item, nested }: { item: BackgroundItem; nested?: boolean }) {
  const { work } = item;
  const duration = work.endedAt && elapsedLabel(work.startedAt, work.endedAt);
  return <WorkRow id={item.id} nested={nested} icon={icons[work.kind]} title={work.title}
    status={statuses[work.status] + (duration ? ` · ${duration}` : "")} running={isBackgroundActive(work)}>
    <WorkDetails work={work}/>
  </WorkRow>;
});

/** This live view is derived from canonical history, including tasks anchored in unloaded turns. */
export function BackgroundWorkPanel({ sessionId, items, online, visible, onError }: {
  sessionId: string; items?: readonly ConversationItem[]; online: boolean; visible: boolean; onError(message: string): void;
}) {
  const client = useAgentClient();
  const groups = useMemo(() => {
    const groups: Record<"Agents" | "Terminals", BackgroundWork[]> = { Agents: [], Terminals: [] };
    for (const item of items ?? []) {
      if (item.type !== "background.updated" || !isBackgroundActive(item.work)) continue;
      const { kind } = item.work;
      groups[kind === "command" || kind === "monitor" ? "Terminals" : "Agents"].push(item.work);
    }
    return groups;
  }, [items]);
  const [popup, setPopup] = useState<{ group: keyof typeof groups; anchor: PopupAnchor }>();
  const work = popup && groups[popup.group];
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const close = useCallback(() => setPopup(undefined), []);
  useEffect(() => { if (!visible || !work?.length) close(); }, [visible, work?.length, close]);
  async function stop(item: BackgroundWork) {
    setStopping(current => new Set(current).add(item.id));
    try { await client.request("session.background.stop", { sessionId, workId: item.id }); }
    catch (error) { onError(errorText(error)); }
    finally { setStopping(current => { const next = new Set(current); next.delete(item.id); return next; }); }
  }
  if (!groups.Agents.length && !groups.Terminals.length) return null;
  return <div className="agent-background-track">
    {(["Agents", "Terminals"] as const).map(group => {
      const count = groups[group].length;
      const Icon = group === "Agents" ? LoaderCircle : Terminal;
      const noun = count === 1 ? group.slice(0, -1) : group;
      return count > 0 && <Button key={group} variant="ghost" className="agent-background-trigger" data-group={group}
        aria-label={`${count} ${noun}`} aria-expanded={popup?.group === group} aria-haspopup="dialog"
        onClick={event => setPopup(popup?.group === group ? undefined : { group, anchor: above(event.currentTarget) })}>
        <Icon className={group === "Agents" && online ? "agent-work-spinner" : undefined} size={14} aria-hidden="true"/>
        <span>{count}<span className="agent-background-noun"> {noun}</span></span><ChevronDown size={13} aria-hidden="true"/>
      </Button>;
    })}
    {popup && !!work?.length && <PopupSurface anchor={popup.anchor} label={popup.group} onClose={close} className="agent-background-popup">
      <div className="choice-group">{popup.group}{!online && " · Reconnecting"}</div>
      {work.map(item => {
        const Icon = icons[item.kind];
        return <section key={item.id} className="agent-background-row">
          <Icon className="agent-background-icon" size={15} aria-hidden="true"/>
          <div className="agent-background-main">
            <div className="agent-background-heading">
              <span className="agent-background-title">{item.title}</span>
              {item.canStop && item.status === "running" && <Button variant="ghost"
                aria-label={`Stop ${item.title}`} disabled={!online || stopping.has(item.id)} onClick={() => void stop(item)}>
                {stopping.has(item.id) ? "Stopping" : "Stop"}
              </Button>}
            </div>
            <div className="agent-background-meta">{names[item.kind]} · {statuses[item.status]} · <Elapsed startedAt={item.startedAt} visible={visible && online}/></div>
            <WorkDetails work={item}/>
          </div>
        </section>;
      })}
    </PopupSurface>}
  </div>;
}
