import { ChevronRight, Clock, LoaderCircle } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { Button } from "../../design/Button";
import { elapsedLabel, type WorkHeader } from "./timelineModel";

export function Elapsed({startedAt,visible}: {startedAt:string;visible:boolean}) {
  const [now,setNow] = useState(Date.now);
  useEffect(()=>{
    setNow(Date.now());
    if (!visible) return;
    const timer = setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[startedAt,visible]);
  return <span className="agent-work-time">{elapsedLabel(startedAt,now)}</span>;
}

export const WorkDisclosure = memo(function WorkDisclosure({header,visible,onToggle}: {
  header:WorkHeader;visible:boolean;onToggle(id:string,element:HTMLElement):void;
}) {
  const StatusIcon = header.working ? LoaderCircle : Clock;
  const label = <>
    <span className="agent-work-summary-icon" aria-hidden="true">
      <StatusIcon size={14} className={header.working ? "agent-work-summary-state agent-work-spinner" : "agent-work-summary-state"}/>
      {header.expandable && <ChevronRight size={14} className="agent-work-chevron"/>}
    </span>
    <span className="agent-work-summary-label">{header.label}</span>
    {header.ticking && header.startedAt && <Elapsed startedAt={header.startedAt} visible={visible}/>}
  </>;
  return <div data-chat-row={header.id} className="agent-work-summary">
    {header.expandable ?
      <Button variant="ghost" className="agent-work-summary-control" aria-label={header.label} aria-expanded={header.expanded} onClick={event=>onToggle(header.id,event.currentTarget.parentElement!)}>{label}</Button> :
      <span className="agent-work-summary-control" role={header.ticking || header.working ? "status" : undefined}>{label}</span>}
  </div>;
});
