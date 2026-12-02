import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import type { Timeline } from "./timelineModel";

const FOLLOW_DISTANCE = 32;
type Anchor = { id:string; offset:number };

function nearEnd(element:HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_DISTANCE;
}

function findRow(element:HTMLElement,id:string) {
  return element.querySelector<HTMLElement>(`[data-chat-row="${CSS.escape(id)}"]`);
}

function capture(element:HTMLElement,target?:HTMLElement): Anchor|undefined {
  const top = element.getBoundingClientRect().top;
  const row = target ?? Array.from(element.querySelectorAll<HTMLElement>("[data-chat-row]"))
    .find(candidate=>candidate.getBoundingClientRect().bottom > top);
  if (row?.dataset.chatRow) return {id:row.dataset.chatRow,offset:row.getBoundingClientRect().top-top};
}

function restore(element:HTMLElement,anchor:Anchor|undefined,hiddenHosts:ReadonlyMap<string,string>) {
  if (!anchor) return;
  const host = hiddenHosts.get(anchor.id);
  const row = findRow(element,anchor.id) ?? (host && findRow(element,host));
  if (!row) return;
  const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
  if (Math.abs(offset-anchor.offset)>1) element.scrollTop+=offset-anchor.offset;
}

export function useTimelineScroll(timeline:Timeline,historyBefore:number|null,onOlder:()=>Promise<void>,onError:(message:string|undefined)=>void) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const reading = useRef<Anchor>(undefined);
  const pageAnchor = useRef<{before:number;position?:Anchor}>(undefined);
  const disclosure = useRef<Anchor>(undefined);
  const hosts = useRef(timeline.hiddenHosts);
  const reviewed = useRef<string>(undefined);
  const [detached,setDetached] = useState(false);
  const [loading,setLoading] = useState(false);

  useLayoutEffect(()=>{
    const list = viewport.current;
    hosts.current = timeline.hiddenHosts;
    if (!list) return;
    if (pageAnchor.current && pageAnchor.current.before !== historyBefore) {
      restore(list,pageAnchor.current.position,hosts.current);
      pageAnchor.current=undefined;
      reading.current=capture(list);
      following.current=nearEnd(list);
      setDetached(!following.current);
    } else if (disclosure.current) {
      restore(list,disclosure.current,hosts.current);
      disclosure.current=undefined;
      reading.current=capture(list);
      following.current=nearEnd(list);
      setDetached(!following.current);
    } else if (following.current) list.scrollTop=list.scrollHeight;
    else restore(list,reading.current,hosts.current);
  },[timeline,historyBefore]);

  useLayoutEffect(()=>{
    const list=viewport.current, body=content.current;
    if (!list || !body) return;
    const observer=new ResizeObserver(()=>{
      if (following.current) list.scrollTop=list.scrollHeight;
      else {
        restore(list,reading.current,hosts.current);
        setDetached(!nearEnd(list));
      }
    });
    observer.observe(list);observer.observe(body);
    return ()=>observer.disconnect();
  },[]);

  function track(list:HTMLDivElement) {
    following.current=nearEnd(list);
    setDetached(!following.current);
    if (!following.current || pageAnchor.current) reading.current=capture(list);
    if (pageAnchor.current) pageAnchor.current.position=reading.current;
  }

  function jumpToEnd() {
    following.current=true;
    setDetached(false);
    if (viewport.current) viewport.current.scrollTop=viewport.current.scrollHeight;
  }

  const beforeToggle=useCallback((element:HTMLElement)=>{
    if (!viewport.current) return;
    disclosure.current=capture(viewport.current,element);
    following.current=false;
  },[]);

  function reviewRequest() {
    const list=viewport.current;
    if (!list || !timeline.pendingIds.length) return;
    const previous=timeline.pendingIds.indexOf(reviewed.current ?? "");
    const id=timeline.pendingIds[(previous+1)%timeline.pendingIds.length]!;
    const row=findRow(list,id);
    if (!row) return;
    reviewed.current=id;
    following.current=false;
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 12;
    row.focus({preventScroll:true});
    reading.current=capture(list);
    setDetached(!nearEnd(list));
  }

  async function older() {
    const list=viewport.current;
    if (!list || historyBefore===null || loading) return;
    pageAnchor.current={before:historyBefore,position:capture(list)};
    following.current=false;setDetached(true);setLoading(true);onError(undefined);
    try { await onOlder(); }
    catch (failure) { pageAnchor.current=undefined;onError(errorText(failure)); }
    finally { setLoading(false); }
  }

  return {viewport,content,detached,loading,track,jumpToEnd,beforeToggle,reviewRequest,older};
}
