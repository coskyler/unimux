import { ArrowDown } from "lucide-react";
import { useCallback, useImperativeHandle, useMemo, useState, type RefObject } from "react";
import type { SessionState } from "../../agentClient/session";
import { Button } from "../../design/Button";
import { projectTimeline } from "./timelineModel";
import { TimelineItem } from "./TimelineItem";
import { WorkDisclosure } from "./WorkDisclosure";
import { usePreservedLayoutChange, useTimelineScroll } from "./useTimelineScroll";

export interface TranscriptHandle { reviewRequest():void }

export function Transcript({ ref, messages, data, live, stopping, sending, visible, onOlder, onError, stopTurn, activeSignInFailure }: {
  ref:RefObject<TranscriptHandle|null>; messages:RefObject<HTMLDivElement|null>;
  data?:SessionState;live:boolean;stopping:boolean;sending:boolean;visible:boolean;
  onOlder():Promise<void>;onError(message:string|undefined):void;stopTurn():void;activeSignInFailure?:string;
}) {
  const [expanded,setExpanded] = useState<Set<string>>(()=>new Set());
  const timeline = useMemo(()=>projectTimeline(data,expanded,{live,stopping,sending}),[data,expanded,live,stopping,sending]);
  const historyBefore=data?.historyBefore ?? null;
  const scroll=useTimelineScroll(timeline,historyBefore,onOlder,onError);
  useImperativeHandle(ref,()=>({reviewRequest:scroll.reviewRequest}),[scroll.reviewRequest]);
  const preserveLayout=usePreservedLayoutChange(scroll.prepareLayoutChange);
  const toggle=useCallback((id:string,element:HTMLElement)=>{
    preserveLayout(element);
    setExpanded(current=>{
      const next=new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  },[preserveLayout]);
  return <div className="agent-transcript-region">
    <div className="agent-transcript scroll-y scroll-isolated" role="region" aria-label="Conversation" tabIndex={timeline.entries.length ? 0 : -1}
      ref={scroll.viewport} onScroll={event=>scroll.track(event.currentTarget)}>
      <div className="agent-lane agent-transcript-content" ref={scroll.content}>
        {historyBefore!==null && <Button disabled={!live || scroll.loading} onClick={()=>void scroll.older()}>{scroll.loading ? "Loading…" : "Load earlier messages"}</Button>}
        {!!timeline.entries.length && <div className="agent-transcript-messages" ref={messages} data-selectable tabIndex={-1}>
          {timeline.entries.map(entry=>{
            if (entry.kind==="work") return <WorkDisclosure key={entry.id} header={entry} visible={visible && live} onToggle={toggle}/>;
            const activeRequest=entry.item.type==="request.opened" && entry.item.request.turnId!==null && entry.item.request.turnId===data?.session.turnId;
            return <TimelineItem key={entry.id} item={entry.item} nested={entry.nested} blocked={entry.blocked} online={live}
              stopping={!!activeRequest && stopping} stopTurn={activeRequest ? stopTurn : undefined} activeSignInFailure={activeSignInFailure}/>;
          })}
        </div>}
      </div>
    </div>
    {scroll.detached && <div className="agent-jump"><Button onClick={scroll.jumpToEnd}><ArrowDown size={13} aria-hidden="true"/>Jump to latest</Button></div>}
  </div>;
}
