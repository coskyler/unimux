import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { errorText } from "../../agentClient/client";
import type { Timeline } from "./timelineModel";

const FOLLOW_DISTANCE = 32;
const HISTORY_PREFETCH_DISTANCE = 300;
type Anchor = { id:string; contentTop:number };
type PrepareLayoutChange = (element:HTMLElement) => (()=>void)|undefined;

/** Complete a deliberate layout change after its own React commit, even when
 * the timeline data and the overall content height have not changed. */
export function usePreservedLayoutChange(prepare:PrepareLayoutChange) {
  const pending=useRef<()=>void>(undefined);
  const finish=useCallback(()=>{
    const complete=pending.current;
    pending.current=undefined;
    complete?.();
  },[]);
  useLayoutEffect(finish);
  useLayoutEffect(()=>finish,[finish]);
  return useCallback((element:HTMLElement)=>{
    pending.current=prepare(element);
  },[prepare]);
}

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
  if (row?.dataset.chatRow) return {id:row.dataset.chatRow,contentTop:row.getBoundingClientRect().top-top+element.scrollTop};
}

function restore(element:HTMLElement,anchor:Anchor|undefined,hiddenHosts:ReadonlyMap<string,string>) {
  if (!anchor) return;
  const host = hiddenHosts.get(anchor.id);
  const row = findRow(element,anchor.id) ?? (host && findRow(element,host));
  if (!row) return;
  const viewport = element.getBoundingClientRect();
  const bounds = row.getBoundingClientRect();
  // Compensate for the row moving in the content, including scroll input still awaiting its event.
  const contentTop = bounds.top - viewport.top + element.scrollTop;
  const shift = contentTop - anchor.contentTop;
  if (Math.abs(shift)>1) {
    element.scrollTop += shift;
    anchor.contentTop = contentTop;
  }
}

export function useTimelineScroll(timeline:Timeline,historyBefore:number|null,onOlder:()=>Promise<void>,onError:(message:string|undefined)=>void) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const historyStart = useRef<HTMLDivElement>(null);
  const loadingHistory = useRef(false);
  const following = useRef(true);
  const reading = useRef<Anchor>(undefined);
  const layoutChange = useRef<Anchor>(undefined);
  const hosts = useRef(timeline.hiddenHosts);
  const reviewed = useRef<string>(undefined);
  const [detached,setDetached] = useState(false);

  const rebase=useCallback((list:HTMLElement)=>{
    following.current=nearEnd(list);
    if (!following.current) reading.current=capture(list);
    setDetached(!following.current);
  },[]);

  const prepareLayoutChange=useCallback<PrepareLayoutChange>((element)=>{
    const list=viewport.current, row=element.closest<HTMLElement>("[data-chat-row]");
    if (!list || !row || !list.contains(row)) return;
    const anchor=capture(list,row);
    if (!anchor) return;
    layoutChange.current=anchor;
    following.current=false;
    return ()=>{
      if (layoutChange.current!==anchor) return;
      layoutChange.current=undefined;
      restore(list,anchor,hosts.current);
      rebase(list);
    };
  },[rebase]);

  useLayoutEffect(()=>{
    const list = viewport.current;
    hosts.current = timeline.hiddenHosts;
    if (!list) return;
    if (layoutChange.current) return;
    if (following.current) list.scrollTop=list.scrollHeight;
    else restore(list,reading.current,hosts.current);
  },[timeline]);

  useLayoutEffect(()=>{
    const list=viewport.current, body=content.current;
    if (!list || !body) return;
    const observer=new ResizeObserver(()=>{
      if (layoutChange.current) return;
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
    if (!layoutChange.current) rebase(list);
  }

  function jumpToEnd() {
    following.current=true;
    setDetached(false);
    if (viewport.current) viewport.current.scrollTop=viewport.current.scrollHeight;
  }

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

  const loadHistory = useEffectEvent(async (before: number) => {
    if (before !== historyBefore || loadingHistory.current) return;
    loadingHistory.current = true;
    try { await onOlder(); }
    catch (failure) { onError(errorText(failure)); }
    finally { loadingHistory.current = false; }
  });

  useEffect(() => {
    if (historyBefore === null || !viewport.current || !historyStart.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.at(-1)?.isIntersecting) void loadHistory(historyBefore);
    }, { root: viewport.current, rootMargin: `${HISTORY_PREFETCH_DISTANCE}px 0px 0px` });
    observer.observe(historyStart.current);
    return () => observer.disconnect();
  }, [historyBefore]);

  return {viewport,content,historyStart,detached,track,jumpToEnd,prepareLayoutChange,reviewRequest};
}
