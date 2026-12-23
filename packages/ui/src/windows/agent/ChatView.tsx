import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { SessionSummary } from "@unimux/daemon-protocol";
import type { ChatBinding, useAgentChat } from "./useAgentChat";
import { Button } from "../../design/Button";
import { useAgentClient } from "../../agentClient/context";
import { ChatComposer } from "./ChatComposer";
import { insertDraftText, WidgetTextInput } from "./composerInput";
import { useSessionTelemetry } from "./ContextMeter";
import { PendingQuestions } from "./QuestionForm";
import { BackgroundWorkPanel } from "./BackgroundWork";
import { QueuedFollowups } from "./QueuedFollowups";
import { SignInCard } from "./SignInCard";
import { Transcript, type TranscriptHandle } from "./Transcript";
import "./agent.css";

export function ChatView({ chat, input, messages, hostControl, inlineConnection = true, optionRowSlots, onRecent, isVisible, isActive, savedState, setSavedState, runTask }: ChatBinding & {
  chat: ReturnType<typeof useAgentChat>;
  input: RefObject<HTMLTextAreaElement | null>;
  messages: RefObject<HTMLDivElement | null>;
  hostControl?: ReactNode;
  inlineConnection?: boolean;
  /** Place settings after the actions in their own row, with this many option buttons. */
  optionRowSlots?: number;
  onRecent(session: SessionSummary): boolean;
  isVisible: boolean;
  isActive: boolean;
}) {
  const transcript = useRef<TranscriptHandle>(null);
  const pending = chat.data?.pending ?? [];
  const questions = pending.filter(request => request.kind === "question");
  const inlineRequestCount = pending.length - questions.length;
  const live = chat.ready && chat.session?.phase === "ready";
  const client = useAgentClient();
  const sessionId = chat.id;
  const through = Math.max(chat.data?.latestFinishedTurn?.sequence ?? 0, chat.data?.latestRequestSequence ?? 0);
  useEffect(() => {
    if (!sessionId || !through || !live || !isVisible || !isActive) return;
    void client.request("session.markRead", { sessionId, through }).catch(error => console.warn("Could not mark chat read", error));
  }, [client, sessionId, through, live, isVisible, isActive]);
  const telemetry = useSessionTelemetry(chat.id, isVisible);
  const insertWidgetText = useCallback((frame: HTMLIFrameElement, text: string) => {
    const field = input.current;
    if (!isActive || !isVisible || !field || field.disabled) return;
    if (document.activeElement === frame || document.activeElement === field) insertDraftText(field, text);
  }, [isActive, isVisible]);

  return (
    <section className="agent-window" aria-label="Agent" data-active={isActive && isVisible}>
      <WidgetTextInput value={insertWidgetText}>
        <Transcript key={chat.id ?? "draft"} ref={transcript} messages={messages} data={chat.data} live={live} stopping={chat.stopping} sending={chat.operation === "sending"} visible={isVisible} stopTurn={()=>void chat.stop()}
          onError={chat.setError}
          activeSignInFailure={chat.selectedProvider && chat.loginId ? chat.authFailure : undefined} />
      </WidgetTextInput>
      <ChatComposer chat={chat} telemetry={telemetry} input={input} visible={isVisible} onSignIn={chat.signIn}
        inlineConnection={inlineConnection} optionRowSlots={optionRowSlots} hostControl={hostControl} onRecent={onRecent}>
        {chat.loginId && chat.selectedProvider && (chat.signedOut || chat.authFailure) && (
          <SignInCard name={chat.selectedProvider.name} signedIn={chat.authState === "signed_in"}
            disabled={!chat.ready} onSignIn={chat.canSignIn ? chat.signIn : undefined} onRetry={chat.canRetryPrompt ? chat.retryPrompt : undefined} />
        )}
        {chat.id && <BackgroundWorkPanel sessionId={chat.id} items={chat.data?.items} online={live} visible={isVisible} onError={chat.setError}/>}
        <QueuedFollowups chat={chat} live={live} onRestore={() => input.current?.focus({ preventScroll: true })}/>
        {!!inlineRequestCount && <div className="agent-request-review">
          <Button variant="ghost" onClick={()=>transcript.current?.reviewRequest()}>{inlineRequestCount === 1 ? "Review request" : `Review requests (${inlineRequestCount})`}</Button>
        </div>}
        {chat.id && <PendingQuestions sessionId={chat.id} requests={questions} online={live} active={isActive && isVisible} attachmentTypes={chat.attachmentTypes} attachmentsReady={!!chat.selectedProvider?.details} runTask={runTask} saved={savedState.questionDraft} onSave={draft => setSavedState(current => {
          if (current.mode !== "session" || current.sessionId !== chat.id || (draft && draft.requestId !== questions[0]?.id)) return current;
          const { questionDraft: _, ...state } = current;
          return draft ? { ...state, questionDraft: draft } : state;
        })}/>}
      </ChatComposer>
    </section>
  );
}
