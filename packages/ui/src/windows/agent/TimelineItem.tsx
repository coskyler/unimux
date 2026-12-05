import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { attachmentKey } from "@unimux/agent-protocol";
import { MessageSquare } from "lucide-react";
import { AssistantProse } from "./AssistantProse";
import { AttachmentPreview, AttachmentStrip } from "./AttachmentPreview";
import { useAgentClient } from "../../agentClient/context";
import { useConversationBody, useNearViewport } from "../../agentClient/content";
import { Button } from "../../design/Button";
import { TurnFailure } from "./TurnFailure";
import { BackgroundHistoryRow } from "./BackgroundWork";
import { ActivityRow, RequestRow } from "./WorkRow";
import type { MessageItem, ItemEntry } from "./timelineModel";

function Message({item,online,nested}: {item:MessageItem;online:boolean;nested?:boolean}) {
  const user = item.type === "message.user";
  const commentary = !user && item.phase === "commentary";
  const client = useAgentClient();
  const {ref,near} = useNearViewport<HTMLElement>();
  const resolveMedia = !user && !item.streaming && item.media === undefined &&
    (item.text.includes("![") || /\.(?:mp4|m4v|mov|webm)\b/i.test(item.text));
  useEffect(()=>{
    if (resolveMedia && online && near) void client.request("session.media.resolve",{sessionId:item.sessionId,itemId:item.id}).catch(()=>{});
  },[client,item.sessionId,item.id,resolveMedia,online,near]);
  return <article ref={ref} className={`agent-message agent-message--${user ? "user" : "assistant"}${commentary ? " agent-message--commentary" : ""}`}
    data-chat-row={item.id} data-nested={nested || undefined}
    aria-label={user ? "You" : "Assistant"}>
    {nested && <MessageSquare size={16} className="agent-work-icon" aria-hidden="true"/>}
    <div className="agent-message-content">
      {user ? <>
        <AttachmentStrip files={item.attachments ?? []} sessionId={item.sessionId} online={online}/>
        {item.text && <p>{item.text}</p>}
        {item.steering && <small className="agent-muted" title={item.steering.detail} role="status">{({
          pending:"Sending guidance…",accepted:"Guidance queued by provider",applied:"Guidance accepted into context",
          rejected:"Guidance was not delivered",uncertain:"Guidance delivery unconfirmed",
        } as const)[item.steering.status]}{item.steering.detail && ` — ${item.steering.detail}`}</small>}
      </> : <>
        <AssistantProse text={item.text} citations={item.citations} media={item.media} sessionId={item.sessionId} online={online}/>
        {item.interrupted && <small className="agent-muted">Response incomplete</small>}
      </>}
      {!user && item.attachments?.filter(file=>!item.media?.some(ref=>ref.attachment && attachmentKey(ref.attachment)===attachmentKey(file))).map(file=><AttachmentPreview key={attachmentKey(file)} file={file} sessionId={item.sessionId} online={online}/>)}
    </div>
  </article>;
}

type RowProps = Omit<ItemEntry,"kind"|"id"> & {
  online:boolean;stopping:boolean;stopTurn?:()=>void;activeSignInFailure?:string;
};
export const TimelineItem = memo(function TimelineItem(props: RowProps) {
  return props.item.deferred ? <DeferredRow {...props}/> : <ItemRow {...props}/>;
});
function DeferredRow(props: RowProps) {
  const {ref,near} = useNearViewport<HTMLDivElement>();
  const body = useConversationBody(props.item, near && props.online);
  const measured = useRef(0);
  const hydrated = !body.item.deferred;
  useLayoutEffect(()=>{
    if (!near || !hydrated || !ref.current) return;
    const node = ref.current;
    const measure = () => { measured.current = node.getBoundingClientRect().height; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return ()=>observer.disconnect();
  },[near,hydrated,ref]);
  // Keep the previous size when a distant body is evicted or reloaded; the
  // transcript's anchor does not move as loaded pages enter/leave the viewport.
  return <div ref={ref} className="agent-deferred-item" style={!near || !hydrated ? {minHeight:measured.current || undefined} : undefined}>
    {(near || !measured.current) && <ItemRow {...props} item={body.item}/>}
    {body.loading && near && <p className="agent-muted">Loading full content…</p>}
    {body.failed && <Button variant="ghost" onClick={body.retry}>Retry loading content</Button>}
  </div>;
}
const ItemRow = memo(function ItemRow({item,nested,blocked,online,stopping,stopTurn,activeSignInFailure}: RowProps) {
  switch (item.type) {
    case "message.user":
    case "message.assistant":
      return <Message item={item} online={online} nested={nested}/>;
    case "tool.updated":
    case "activity.updated":
      if ((item.category === "image" || item.category === "media")) return <div data-chat-row={item.id}>
        {item.attachments?.length ? item.attachments.map(file=><AttachmentPreview key={attachmentKey(file)} sessionId={item.sessionId} file={file} online={online}/>) :
          <p className="agent-muted">{item.status === "running" ? "Saving media…" : item.detail ?? "Media unavailable"}</p>}
      </div>;
      return <ActivityRow item={item} nested={nested} blocked={blocked}/>;
    case "background.updated":
      return <BackgroundHistoryRow item={item} nested={nested}/>;
    case "request.opened":
      return <RequestRow item={item} nested={nested} online={online} stopping={stopping} stopTurn={stopTurn}/>;
    case "session.status":
      if (item.errorCode === "authentication_required" && item.turnId === activeSignInFailure) return null;
      return <div data-chat-row={item.id}>
        {item.outcome === "failed" && (item.errorCode === "authentication_required" ?
          <p className="agent-muted">Provider sign-in was required.</p> : <TurnFailure item={item}/>)}
        {item.outcome === "interrupted" && item.error && <div className="agent-message agent-message--notice"><pre>{item.error}</pre></div>}
      </div>;
    case "turn.outputTruncated":
      return <p className="agent-message agent-message--notice" data-chat-row={item.id}>The daemon reached its output limit for this turn.</p>;
  }
});
