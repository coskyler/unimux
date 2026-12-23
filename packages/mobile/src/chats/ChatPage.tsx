import { type RefObject, useLayoutEffect, useReducer, useRef, useSyncExternalStore } from "react";
import { ChevronLeft, SquarePen } from "lucide-react";
import { ChatView, useAgentChat } from "@unimux/ui/chat";
import { IconButton } from "@unimux/ui/design";
import type { Drafts } from "./drafts";
import { HostPicker, type HostChoice } from "./HostPicker";
import { useSlide } from "../useSlide";
import { ConnectionNotice } from "../network/ConnectionNotice";

// Five 44pt targets (including Connections) leave 125pt for the model at 375pt.
const wideComposer = window.matchMedia("(min-width: 375px)");
function watchWidth(change: () => void) {
  wideComposer.addEventListener("change", change);
  return () => wideComposer.removeEventListener("change", change);
}

export function ChatPage({ focusDraft, list, choice, drafts, visible, back, create, resume }: {
  focusDraft: boolean;
  list: RefObject<HTMLElement | null>;
  choice: HostChoice;
  drafts: Drafts;
  visible: boolean;
  back(): void;
  create(): void;
  resume(id: string): void;
}) {
  const [, changed] = useReducer(n => n + 1, 0);
  const record = drafts.active!;
  const binding = drafts.binding(record, changed);
  const chat = useAgentChat(binding, choice.host.homeDirectory, choice.select);
  const slots = useSyncExternalStore(watchWidth, () => wideComposer.matches ? 4 : 3);
  const input = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const pending = !!chat.operation || chat.attaching;
  const { handle, close } = useSlide("page", back, pending, list);
  const title = chat.data?.session.title || (chat.id ? "Chat" : "New chat");

  useLayoutEffect(() => {
    if (focusDraft && !chat.id) input.current?.focus({ preventScroll: true });
  }, []);

  return <main className="screen chat-page" ref={handle} aria-label={title}>
    <header className="bar">
      <IconButton aria-label="Back to chats" disabled={pending} onClick={close}><ChevronLeft/></IconButton>
      <div className="chat-title">
        <h2>{title}</h2>
        {visible ? <ConnectionNotice fallback={choice.host.name}/> : <span>{choice.host.name}</span>}
      </div>
      <IconButton aria-label="New chat" disabled={pending || !chat.ready} onClick={create}><SquarePen/></IconButton>
    </header>
    {drafts.error && <p className="connection" role="alert">{drafts.error}</p>}
    <ChatView {...binding} chat={chat} messages={messages} input={input} inlineConnection={false} optionRowSlots={slots}
      hostControl={<HostPicker {...choice} compact select={chat.selectHost} locked={!chat.canChangeHost}/>}
      isVisible={visible} isActive={visible} onRecent={session => {
        if (!pending && !chat.unconfirmed && !chat.withdrawal) resume(session.id);
        return false;
      }}/>
  </main>;
}
