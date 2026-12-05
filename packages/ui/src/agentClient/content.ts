import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Attachment, ConversationItem } from "@unimux/agent-protocol";
import { rpcError } from "@unimux/agent-protocol/constants";
import { AgentRpcError, type AgentClient } from "./client";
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

async function readTextPage(client: AgentClient, item: ConversationItem, offset: number) {
  const page = await client.request("session.item.text", {sessionId:item.sessionId, itemId:item.id, revision:item.revision, offset});
  if (!page.text.length || offset + page.text.length > page.length) throw new Error("Incomplete streaming text");
  return page.text;
}

/** A one-off read takes the observed prefix even if more tokens arrive. If the
 * provider settles first, read its authoritative replacement at the same anchor. */
export async function readCompleteItem(client: AgentClient, item: ConversationItem): Promise<ConversationItem> {
  if (item.type === "message.assistant" && item.streaming && item.deferred && item.textLength !== undefined) {
    let text = item.text;
    try {
      while (text.length < item.textLength) text += (await readTextPage(client, item, text.length)).slice(0, item.textLength - text.length);
      return { ...item, text, deferred: undefined };
    } catch (error) {
      if (!(error instanceof AgentRpcError) || error.code !== rpcError.conflict) throw error;
      const { timeline } = await client.request("session.history", {sessionId:item.sessionId, after:item.sequence - 1, before:item.sequence + 1, limit:1});
      const settled = timeline[0];
      if (settled?.id !== item.id || settled.revision <= item.revision || (settled.type === "message.assistant" && settled.streaming)) throw error;
      item = settled;
    }
  }
  return item.deferred ? { ...item, ...(await readItemFields(client, item)), deferred: undefined } : item;
}

type LoadedBody = { key: string; revision: number; fields: Record<string, unknown>; streaming: boolean };

/** A mounted row owns its growing prefix. Completion can correct any character,
 * so only an exact-revision body can replace that prefix at settlement. */
export function useConversationBody(item: ConversationItem, enabled: boolean) {
  const client = useAgentClient();
  const key = JSON.stringify([item.sessionId, item.id]);
  const [loaded, setLoaded] = useState<LoadedBody>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const inline = useRef<{ key: string; text: string }>(undefined);
  const stream = item.type === "message.assistant" && item.streaming === true;
  useLayoutEffect(() => {
    if (stream && !item.deferred) inline.current = { key, text: item.text };
    else if (!item.deferred) inline.current = undefined;
  }, [key, item, stream]);

  const body = loaded?.key === key ? loaded : undefined;
  const hydrated = !body?.streaming && body?.revision === item.revision;
  const previousText = body?.streaming ? body.fields.text as string : inline.current?.key === key ? inline.current.text : undefined;
  const prefix = previousText ?? (item.type === "message.assistant" ? item.text : "");
  const more = stream && item.textLength !== undefined && prefix.length < item.textLength;
  const offset = stream && item.deferred ? prefix.length : 0;
  const exactRevision = stream ? undefined : item.revision;
  const read = enabled && !!item.deferred && (stream ? more : !hydrated);

  useEffect(() => {
    if (!item.deferred) setLoaded(undefined);
    setFailed(false);
    if (!read) return;
    const controller = new AbortController();
    // Sample append-only growth at a steady cadence. New metadata does not
    // restart a pending read while its starting offset is still the same.
    const timer = setTimeout(async () => {
      try {
        let fields: Record<string, unknown>;
        if (stream) {
          const suffix = await readTextPage(client, item, offset);
          fields = { text: prefix + suffix };
        } else {
          fields = await readItemFields(client, item, controller.signal);
        }
        if (!controller.signal.aborted) setLoaded({ key, revision: item.revision, fields, streaming: stream });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, stream ? 60 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [client, key, enabled, item.deferred, read, offset, exactRevision, stream, retry]);

  let displayed = item;
  if (item.deferred && hydrated) displayed = { ...item, ...body.fields, deferred: undefined } as ConversationItem;
  else if (item.deferred && item.type === "message.assistant" && previousText !== undefined) displayed = { ...item, text: previousText };
  const incomplete = !!item.deferred && (stream ? more : !hydrated);
  return { item: displayed, loading: incomplete && !(read && failed), failed: read && failed, retry: () => setRetry(n => n + 1) };
}
