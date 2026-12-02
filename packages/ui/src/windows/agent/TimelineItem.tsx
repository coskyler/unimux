import { memo } from "react";
import { MessageSquare } from "lucide-react";
import { AssistantProse } from "./AssistantProse";
import { AttachmentImage } from "./AttachmentImage";
import { TurnFailure } from "./TurnFailure";
import { ActivityRow, RequestRow } from "./WorkRow";
import type { MessageItem, ItemEntry } from "./timelineModel";

function Message({item,online,nested}: {item:MessageItem;online:boolean;nested?:boolean}) {
  const user = item.type === "message.user";
  const commentary = !user && item.phase === "commentary";
  return <article className={`agent-message agent-message--${user ? "user" : "assistant"}${commentary ? " agent-message--commentary" : ""}`}
    data-chat-row={item.id} data-nested={nested || undefined}
    aria-label={user ? "You" : "Assistant"}>
    {nested && <MessageSquare size={16} className="agent-work-icon" aria-hidden="true"/>}
    <div className="agent-message-content">
      {user ? <>
        {item.text && <p>{item.text}</p>}
        {item.steering && <small className="agent-muted" title={item.steering.detail} role="status">{({
          pending:"Sending guidance…",accepted:"Guidance queued by provider",applied:"Guidance accepted into context",
          rejected:"Guidance was not delivered",uncertain:"Guidance delivery unconfirmed",
        } as const)[item.steering.status]}{item.steering.detail && ` — ${item.steering.detail}`}</small>}
      </> : <>
        <AssistantProse text={item.text} citations={item.citations}/>
        {item.interrupted && <small className="agent-muted">Response incomplete</small>}
      </>}
      {item.attachments?.map(file=><AttachmentImage key={file.id} file={file} sessionId={item.sessionId} online={online}/>)}
    </div>
  </article>;
}

export const TimelineItem = memo(function TimelineItem({item,nested,blocked,online,stopping,stopTurn,activeSignInFailure}: Omit<ItemEntry,"kind"|"id"> & {
  online:boolean;stopping:boolean;stopTurn?:()=>void;activeSignInFailure?:string;
}) {
  switch (item.type) {
    case "message.user":
    case "message.assistant":
      return <Message item={item} online={online} nested={nested}/>;
    case "tool.updated":
    case "activity.updated":
      if (item.category === "image") return <div data-chat-row={item.id}>
        {item.attachments?.length ? item.attachments.map(file=><AttachmentImage key={file.id} sessionId={item.sessionId} file={file} online={online}/>) :
          <p className="agent-muted">{item.status === "running" ? "Saving image…" : item.detail ?? "Image unavailable"}</p>}
      </div>;
      return <ActivityRow item={item} nested={nested} blocked={blocked}/>;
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
