import { useEffect, useRef, useState } from "react";
import type { Attachment, ConversationItem } from "@unimux/agent-protocol";
import type { AgentClient } from "./client";
import { useAgentClient } from "./context";

export function useNearViewport<T extends HTMLElement>(enabled = true) {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node) return;
    const observer = new IntersectionObserver(([entry]) => setNear(!!entry?.isIntersecting), { rootMargin: "200px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return { ref, near };
}

export function useAttachmentUrl(file: Attachment, sessionId: string | undefined, enabled: boolean) {
  const client = useAgentClient();
  const key = JSON.stringify([file.id,file.name,file.size,file.mimeType,file.draftKey,sessionId]);
  const [state, setState] = useState<{ key: string; url?: string; failed?: true }>();
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    void client.request("attachment.url",{ file, ...(sessionId && { sessionId }) }).then(({url}) => {
      if (!disposed) setState({key,url});
    }, () => { if (!disposed) setState({key,failed:true}); });
    return () => { disposed = true; };
  },[client,key,enabled]);
  return state?.key === key ? state : undefined;
}

export async function readItemFields(client: AgentClient, item: ConversationItem, signal?: AbortSignal) {
  let offset = 0, size: number | undefined;
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const parts: string[] = [];
  do {
    const page = await client.request("session.item.read",{sessionId:item.sessionId,itemId:item.id,revision:item.revision,offset});
    signal?.throwIfAborted();
    if (size !== undefined && size !== page.size) throw new Error("Conversation payload changed");
    size = page.size;
    const bytes = Uint8Array.from(atob(page.data), c=>c.charCodeAt(0));
    if (!bytes.length || offset + bytes.length > size) throw new Error("Incomplete conversation payload");
    offset += bytes.length;
    parts.push(decoder.decode(bytes,{stream:offset<size}));
  } while (offset < size!);
  return JSON.parse(parts.join("")) as Record<string,unknown>;
}

/** The body belongs to one canonical item revision. Retrieve pages only while
 * the item is visible/expanded; never merge a stale revision into newer metadata. */
export function useConversationBody(item: ConversationItem, enabled: boolean) {
  const client = useAgentClient();
  const [body,setBody] = useState<{revision:number; fields:Record<string,unknown>}>();
  const [failed,setFailed] = useState<number>();
  const [retry,setRetry] = useState(0);
  useEffect(() => {
    if (!item.deferred) { setBody(undefined); return; }
    if (!enabled) { setBody(undefined); return; }
    if (body?.revision === item.revision) return;
    let disposed = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        const fields = await readItemFields(client,item,controller.signal);
        if (!disposed) {setBody({revision:item.revision,fields});setFailed(undefined); }
      })().catch(()=>{if(!disposed)setFailed(item.revision);});
    }, item.type === "message.assistant" && item.streaming ? 180 : 0);
    return () => {disposed=true;controller.abort();clearTimeout(timer);};
  },[client,item.id,item.revision,item.deferred,enabled,retry]);
  const hydrated = body?.revision === item.revision;
  return { item: hydrated ? {...item,...body.fields,deferred:undefined} as ConversationItem : item,
    loading: item.deferred && !hydrated && failed !== item.revision, failed: failed === item.revision && !hydrated,
    retry:()=>{setFailed(undefined);setRetry(n=>n+1);} };
}
