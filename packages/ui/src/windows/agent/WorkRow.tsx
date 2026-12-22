import { Brain, Check, Circle, ClipboardList, FileText, Globe, Image, List, LoaderCircle, Minimize2, Pencil, Plug, Search, Shield, Terminal, Users, type LucideIcon } from "lucide-react";
import { attachmentKey, activityCategory, type ActivityCategory, type ActivityUpdate } from "@unimux/daemon-protocol";
import { createContext, memo, useContext, useState, type ReactNode } from "react";
import { activityLabel, type ActivityItem, type RequestItem } from "./timelineModel";
import { ApprovalActions, ApprovalContext } from "./ApprovalContent";
import { InteractionForm } from "./InteractionForm";
import { QuestionPrompt } from "./QuestionForm";
import { AttachmentPreview } from "./AttachmentPreview";
import { AssistantProse } from "./AssistantProse";

const icons = {
  reasoning: Brain, plan: ClipboardList, compaction: Minimize2, read: FileText, list: List, edit: Pencil,
  search: Search, webSearch: Globe, command: Terminal, mcp: Plug, subagent: Users, tool: Terminal, image: Image, media: Image,
} satisfies Record<ActivityCategory, LucideIcon>;

// Only user-opened section IDs outlive the mounted window, never their bodies.
export const OpenWorkDetails = createContext<Set<string> | undefined>(undefined);

function WorkDetail({id,summary,children}:{id:string;summary:ReactNode;children:()=>ReactNode}) {
  const details = useContext(OpenWorkDetails);
  const [open, setOpen] = useState(() => details?.has(id) ?? false);
  return <details className="agent-work-detail" open={open} onToggle={event => {
    const next = event.currentTarget.open;
    if (next) details?.add(id);
    else details?.delete(id);
    setOpen(next);
  }}>
    <summary>{summary}</summary>
    {open && children()}
  </details>;
}

type WorkRowProps = {
  id?: string; nested?: boolean; icon?: LucideIcon; title: string; status?: string; running?: boolean;
  pending?: boolean; region?: string; updating?: boolean; children?: ReactNode;
};
export function WorkRow({id,nested,icon:Icon,title,status,running,pending,region,updating,children}: WorkRowProps) {
  return <section className="agent-work-row" data-chat-row={id} data-nested={nested || undefined}
      aria-busy={updating || undefined} data-incomplete-body={updating || undefined}
      data-pending={pending || undefined} data-caption={!Icon || undefined} aria-label={region} tabIndex={pending ? -1 : undefined}>
    {Icon && <Icon size={16} className="agent-work-icon" aria-hidden="true"/>}
    <div className="agent-work-main">
      <header className="agent-work-heading">
        <h3 className="agent-work-title">{title}</h3>
        {status && <span className="agent-work-status">{running && <LoaderCircle size={12} className="agent-work-spinner" aria-hidden="true"/>}{status}</span>}
      </header>
      {children && <div className="agent-work-body">{children}</div>}
    </div>
  </section>;
}

function PlanSteps({activity}: {activity:ActivityUpdate}) {
  if (!activity.steps?.length) return null;
  return <ol className="agent-plan-steps">{activity.steps.map((step,index)=>{
    const Icon = step.status === "completed" ? Check : step.status === "running" && activity.status === "running" ? LoaderCircle : Circle;
    return <li key={index}><Icon size={14} className={Icon === LoaderCircle ? "agent-work-spinner" : undefined} aria-hidden="true"/>
      <span>{step.text}</span><small>{step.status === "completed" ? "Done" : step.status === "running" ? activity.status === "running" ? "In progress" : "Not confirmed" : "Pending"}</small></li>;
  })}</ol>;
}

const STATUS = {running:"Running",completed:undefined,failed:"Failed",interrupted:"Stopped",unconfirmed:"Completion unconfirmed"} as const;

export const ActivityRow = memo(function ActivityRow({item,preview,nested,blocked,embedded,online}: {item:ActivityItem;preview?:ActivityItem;online?:boolean;nested?:boolean;blocked?:boolean;embedded?:boolean}) {
  const files = embedded ? undefined : item.attachments;
  const content = preview ?? item;
  const fileOccurrences = new Map<string, number>();
  return <WorkRow id={embedded ? undefined : item.id} nested={nested} icon={icons[activityCategory(item)]} title={activityLabel(item)}
    updating={!!preview} running={!blocked && item.status === "running"}
    status={blocked && item.status === "running" ? "Awaiting approval" : preview && item.status !== "running" ? "Updating output…" : STATUS[item.status]}>
    {content.steps?.length ? <PlanSteps activity={content}/> : null}
    {item.progress && <p className="agent-muted">{item.progress}</p>}
    {content.detail && (item.category === "reasoning" || item.category === "plan" ?
      <div className="agent-work-prose"><AssistantProse text={content.detail}/></div> : <pre className="agent-work-block scroll-y" data-selectable>{content.detail}</pre>)}
    {content.fileChanges?.map(change => {
      const file = JSON.stringify([item.id, "file", change.path, change.movePath, change.operation]);
      const occurrence = fileOccurrences.get(file) ?? 0;
      fileOccurrences.set(file, occurrence + 1);
      const id = `${occurrence}:${file}`;
      return <WorkDetail key={id} id={id} summary={<>{change.operation === "add" ? "Added" : change.operation === "delete" ? "Deleted" : "Changed"} {change.path}{change.movePath && ` → ${change.movePath}`}</>}>
        {()=><pre className="agent-work-block agent-diff scroll-y" data-selectable>{change.diff.split("\n").map((line,index)=><span key={index} data-diff={line.startsWith("+") ? "add" : line.startsWith("-") ? "delete" : undefined}>{line}{"\n"}</span>)}</pre>}
      </WorkDetail>;
    })}
    {(content.output || !!files?.length) && <WorkDetail id={JSON.stringify([item.id, "output"])} summary="Output">{() => <>
      {content.output && <pre className="agent-work-block scroll-y" data-selectable>{content.output}</pre>}
      {files?.map(file => <AttachmentPreview key={attachmentKey(file)} file={file} sessionId={item.sessionId} online={online}/>)}
    </>}</WorkDetail>}
    {item.truncated && <small className="agent-muted">Activity detail truncated</small>}
  </WorkRow>;
});

function resolutionLabel(item:RequestItem): string | undefined {
  const {request,resolution} = item;
  if (!resolution) return request.kind === "question" ? undefined : "Awaiting input";
  if (resolution.status === "expired") return "Expired";
  if (resolution.status === "cancelled") return "Cancelled";
  const response = resolution.response;
  if (request.kind === "approval" && response && "choice" in response) {
    const choice = request.choices.find(choice=>choice.id === response.choice);
    if (!choice) return "Responded";
    if (choice.effect === "allow") return { once:"Approved once", turn:"Approved for this turn", session:"Approved for this session", always:"Always approved" }[choice.scope];
    return choice.effect === "deny" ? "Denied" : "Stopped";
  }
  if (request.kind === "question") return "Answered";
  if (response && "choice" in response && response.choice === "decline") return "Declined";
  return "Resolved";
}

export const RequestRow = memo(function RequestRow({item,nested,online,stopping,stopTurn}: {
  item:RequestItem;nested?:boolean;online:boolean;stopping:boolean;stopTurn?:()=>void;
}) {
  const {request,resolution} = item;
  const pending = !resolution;
  if (request.kind === "question" && pending) return null;
  const approval = request.kind === "approval";
  const title = request.kind === "question" ? "Agent questions" : request.title;
  const region = approval ? "Approval request" : "MCP interaction";
  const status = pending && approval ? request.turnId ? "Permission required" : "Background permission required" : resolutionLabel(item);
  return <WorkRow id={item.id} nested={nested} icon={approval ? Shield : request.kind === "question" ? undefined : Plug}
    title={title} status={status} pending={pending} region={pending ? region : undefined}>
    {request.kind === "approval" ? <>
      {pending ? <ApprovalContext request={request}/> :
        (request.detail || request.description || request.reason || request.blockedPath) && <WorkDetail id={JSON.stringify([item.id, "request"])} summary="Request details">{()=><div className="agent-work-body"><ApprovalContext request={request}/></div>}</WorkDetail>}
      {pending && <ApprovalActions sessionId={item.sessionId} request={request} online={online} stopping={stopping} stopTurn={stopTurn}/>}
    </> : pending && request.kind !== "question" ?
      <InteractionForm sessionId={item.sessionId} request={request} online={online}/> : <>
      {request.kind === "question" ? request.questions.map(question=><div className="agent-work-answer" key={question.id}>
        <QuestionPrompt question={question}/>
        {resolution?.response && "answers" in resolution.response && <p className="agent-question-answer agent-muted">{resolution.response.answers[question.id]?.map(answer=>question.options?.find(option=>option.id === answer)?.label ?? answer).join(", ")}</p>}
      </div>) : <p>{request.description}</p>}
      {resolution?.redacted && <small className="agent-muted">Response not stored</small>}
    </>}
  </WorkRow>;
});
