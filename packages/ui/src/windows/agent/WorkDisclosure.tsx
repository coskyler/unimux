import { ChevronRight, Clock, LoaderCircle } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../design/Button";
import { elapsedLabel, type WorkHeader } from "./timelineModel";

const ACTIVITY_LABEL_DELAY_MS = 500;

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

function useWorkLabel(header: WorkHeader, visible: boolean) {
  const activityId = header.activity?.id;
  const pending = useRef<{ id: string; showAt: number }>(undefined);
  const [activityText, setActivityText] = useState<string>();
  useEffect(() => {
    if (!activityId || !visible) {
      pending.current = undefined;
      setActivityText(undefined);
      return;
    }
    const now = performance.now();
    if (pending.current?.id !== activityId) pending.current = { id: activityId, showAt: now + ACTIVITY_LABEL_DELAY_MS };
    const remaining = pending.current.showAt - now;
    if (remaining <= 0) {
      setActivityText(header.label);
      return;
    }
    const timer = setTimeout(() => setActivityText(header.label), remaining);
    return () => clearTimeout(timer);
  }, [activityId, header.label, visible]);
  return header.activity ? activityText ?? header.activity.fallbackLabel : header.label;
}

export const WorkDisclosure = memo(function WorkDisclosure({header,visible,onToggle}: {
  header:WorkHeader;visible:boolean;onToggle(id:string,element:HTMLElement):void;
}) {
  const text = useWorkLabel(header, visible);
  const labelRef = useRef<HTMLSpanElement>(null);
  const previousText = useRef(text);
  useLayoutEffect(() => {
    if (previousText.current === text) return;
    previousText.current = text;
    if (!visible || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const fade = labelRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: "ease-out" });
    return () => fade?.cancel();
  }, [text, visible]);
  const StatusIcon = header.working ? LoaderCircle : Clock;
  const label = <>
    <span className="agent-work-summary-icon" aria-hidden="true">
      <StatusIcon size={14} className={header.working ? "agent-work-summary-state agent-work-spinner" : "agent-work-summary-state"}/>
      {header.expandable && <ChevronRight size={14} className="agent-work-chevron"/>}
    </span>
    <span ref={labelRef} className="agent-work-summary-label">{text}</span>
    {header.ticking && header.startedAt && <Elapsed startedAt={header.startedAt} visible={visible}/>}
  </>;
  return <div data-chat-row={header.id} className="agent-work-summary">
    {header.expandable ?
      <Button variant="ghost" className="agent-work-summary-control" aria-label={text} aria-expanded={header.expanded} onClick={event=>onToggle(header.id,event.currentTarget.parentElement!)}>{label}</Button> :
      <span className="agent-work-summary-control" role={header.ticking || header.working ? "status" : undefined}>{label}</span>}
  </div>;
});
