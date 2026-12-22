import { memo, useLayoutEffect, useRef, type ReactNode } from "react";
import { attachmentKey } from "@unimux/daemon-protocol";
import { CircleAlert, CloudOff, LoaderCircle, MessageSquare, RotateCcw } from "lucide-react";
import { AssistantProse } from "./AssistantProse";
import { AttachmentPreview, AttachmentStrip } from "./AttachmentPreview";
import { useConversationBody } from "../../agentClient/content";
import { Button } from "../../design/Button";
import { TurnFailure } from "./TurnFailure";
import { BackgroundHistoryRow } from "./BackgroundWork";
import { ActivityRow, RequestRow } from "./WorkRow";
import { isActivity, mediaOutput, type ActivityItem, type MessageItem, type ItemEntry } from "./timelineModel";
import { MessageStatus, SteeringStatus } from "./MessageStatus";

function Message({item,online,nested,bodyStatus}: {item:MessageItem;online:boolean;nested?:boolean;bodyStatus?:ReactNode}) {
  const user = item.type === "message.user";
  const commentary = !user && (item.superseded || item.phase === "commentary");
  return <article className={`agent-message agent-message--${user ? "user" : "assistant"}${commentary ? " agent-message--commentary" : ""}`}
    data-chat-row={item.id} data-nested={nested || undefined}
    aria-label={user ? "You" : "Assistant"}>
    {nested && <MessageSquare size={16} className="agent-work-icon" aria-hidden="true"/>}
    <div className={user ? "agent-user-message" : "agent-assistant-message"}>
    {bodyStatus}
    {!user && item.interrupted && (item.superseded
      ? <MessageStatus icon={RotateCcw} label="Earlier response attempt"/>
      : <MessageStatus icon={CircleAlert} label="Response incomplete" warning/>)}
    {user && item.steering && <SteeringStatus delivery={item.steering}/>}
    <div className="agent-message-content">
      {user ? <>
        <AttachmentStrip files={item.attachments ?? []} sessionId={item.sessionId} online={online}/>
        {item.text && <p>{item.text}</p>}
      </> : <AssistantProse text={item.text} streaming={item.streaming} settled={!item.streaming && !item.deferred && !item.interrupted} citations={item.citations} sessionId={item.sessionId} online={online}/>}
      {!user && item.attachments?.map(file=><AttachmentPreview key={attachmentKey(file)} file={file} sessionId={item.sessionId} online={online}/>)}
    </div>
    </div>
  </article>;
}

type RowProps = Omit<ItemEntry,"kind"|"id"> & {
  online:boolean;stopping:boolean;stopTurn?:()=>void;activeSignInFailure?:string;
};
export const TimelineItem = memo(function TimelineItem(props: RowProps) {
  const body = useConversationBody(props.item,props.online);
  // Only the mounted row can preview its last complete activity body. Never
  // carry forward interaction controls, status, or attachments.
  const previous = useRef<ActivityItem>(undefined);
  useLayoutEffect(() => {
    if (!isActivity(body.item) || body.failed) previous.current = undefined;
    else if (!body.loading) previous.current = body.item;
  }, [body.item, body.loading, body.failed]);
  if (body.item.type === "message.user" || body.item.type === "message.assistant") {
    const hidden = props.online && body.item.type === "message.assistant" && body.item.streaming;
    const status = body.failed ? <span data-incomplete-body><MessageStatus icon={RotateCcw} label="Retry loading content" retry={body.retry}/></span>
      : body.loading ? <span data-incomplete-body={props.online ? "loading" : "offline"} data-layout-pending={props.online || undefined} hidden={hidden}>
          <MessageStatus icon={props.online ? LoaderCircle : CloudOff} pending={props.online}
            label={props.online ? "Loading full content…" : "Full content unavailable while disconnected."}/>
        </span> : undefined;
    return <Message item={body.item} online={props.online} nested={props.nested} bodyStatus={status}/>;
  }
  const last = previous.current;
  const preview = body.loading && props.online && isActivity(body.item) && !mediaOutput(body.item) &&
    last?.id === body.item.id && last.revision < body.item.revision && last.category === body.item.category
    ? last : undefined;
  return <>
    <ItemRow {...props} item={body.item} preview={preview}/>
    {body.loading && !preview && <p className="agent-muted" data-incomplete-body={props.online ? "loading" : "offline"} data-layout-pending={props.online || undefined}>
      {props.online ? "Loading full content…" : "Full content unavailable while disconnected."}
    </p>}
    {body.failed && <Button data-incomplete-body variant="ghost" onClick={body.retry}>Retry loading content</Button>}
  </>;
});
const ItemRow = memo(function ItemRow({item,preview,nested,blocked,online,stopping,stopTurn,activeSignInFailure}: Omit<RowProps, "item"> & {item: Exclude<RowProps["item"], MessageItem>; preview?: ActivityItem}) {
  switch (item.type) {
    case "tool.updated":
    case "activity.updated": {
      const media = mediaOutput(item);
      if (!media) return <ActivityRow item={item} preview={preview} nested={nested} blocked={blocked} online={online}/>;
      return <div data-chat-row={item.id}>
        {nested && <ActivityRow item={item} nested blocked={blocked} embedded/>}
        {media.map(file=><AttachmentPreview key={attachmentKey(file)} sessionId={item.sessionId} file={file} online={online}/>)}
      </div>;
    }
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
