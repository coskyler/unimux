import { ArrowUpRight, CornerUpLeft, X } from "lucide-react";
import { Button, IconButton } from "../../design/Button";
import type { useAgentChat } from "./useAgentChat";

type QueueControls = Pick<ReturnType<typeof useAgentChat>,
  "data" | "busy" | "canRestore" | "canSteer" | "restoreQueued" | "steerQueued" | "queueAction" | "withdrawal" | "operation">;

export function QueuedFollowups({ chat, live, onRestore }: { chat: QueueControls; live: boolean; onRestore(): void }) {
  const queued = chat.data?.queued ?? [];
  if (!queued.length) return null;
  const disabled = !live || !!chat.withdrawal || !!chat.operation;
  return <section className="agent-interactions agent-queue scroll-y" aria-label="Queued follow-ups">
    <header className="agent-queue-header">
      <span>Queued follow-ups ({queued.length})</span>
      {!chat.busy && <Button variant="ghost" disabled={disabled} onClick={() => void chat.queueAction()}>Send next</Button>}
    </header>
    {queued.map(item => {
      const text = item.text || item.attachments?.map(file => file.name).join(", ");
      return <div key={item.clientMessageId} className="agent-queue-row">
        <span className="agent-queued-text" title={text}>{text}</span>
        <div className="agent-queue-actions">
          <IconButton aria-label="Return to composer" title={!chat.canRestore ? "Clear the composer draft before returning this message" : "Return to composer"}
            disabled={!live || !chat.canRestore} onClick={() => void chat.restoreQueued(item).then(onRestore)}><CornerUpLeft size={14}/></IconButton>
          {chat.canSteer && !item.command && <Button variant="ghost" aria-label="Steer now" title="Steer now"
            className="agent-queue-steer" disabled={!live} onClick={() => void chat.steerQueued(item)}><ArrowUpRight size={14}/><span>Steer now</span></Button>}
          <IconButton aria-label="Remove" title="Remove" disabled={disabled} onClick={() => void chat.queueAction(item.clientMessageId)}><X size={14}/></IconButton>
        </div>
      </div>;
    })}
  </section>;
}
