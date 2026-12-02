import { useEffect, useRef } from "react";
import { MAX_PROMPT_CHARS } from "@unimux/agent-protocol/constants";
import type { AgentClient } from "../../agentClient/client";
import { agentAttention } from "./attention";
import { useAgentClient } from "../../agentClient/context";
import { isSelectAll, isTextField } from "../../keyboard";
import { useWindowApi } from "../api";
import { defineWindow, isObject, type WindowProps, type WindowRecord } from "../registry";
import { Button } from "../../design/Button";
import { ChatComposer } from "./ChatComposer";
import { SignInCard } from "./ProviderSignIn";
import { Transcript, type TranscriptHandle } from "./Transcript";
import { providerName, readAttachments, readPending, useAgentChat, type AgentState } from "./useAgentChat";
import "./agent.css";

function AgentWindow({ savedState, setSavedState, runTask, isVisible, isActive, homeDirectory, sessionRecord }: WindowProps<AgentState> & {
  homeDirectory: string;
  sessionRecord(sessionId: string): WindowRecord;
}) {
  const client = useAgentClient();
  const windowApi = useWindowApi();
  const chat = useAgentChat({ savedState, setSavedState, runTask }, homeDirectory);
  const input = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const transcript = useRef<TranscriptHandle>(null);
  const focused = useRef(false);
  const pending = chat.data?.pending ?? [];
  const live = chat.ready && chat.session?.phase === "ready";

  useEffect(() => {
    if (!isActive || !isVisible || focused.current || savedState.mode !== "setup") return;
    focused.current = true;
    input.current?.focus({ preventScroll: true });
  }, [isActive, isVisible, savedState.mode]);

  useEffect(() => {
    const field = input.current;
    const panel = field?.closest('[role="tabpanel"]');
    if (!isActive || !isVisible || !field || !panel) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || event.defaultPrevented || target.closest("[role=dialog], [role=menu]")) return;
      const onTab = target.matches('[role="tab"][aria-selected="true"]') && target.getAttribute("aria-controls") === panel.id;
      if (!onTab && target !== document.body && !panel.contains(target)) return;
      if (isSelectAll(event)) {
        if (isTextField(target) && (target !== field || field.value.length > 0)) return;
        event.preventDefault();
        const region = messages.current;
        if (region?.hasChildNodes()) {
          region.focus({ preventScroll: true });
          window.getSelection()?.selectAllChildren(region);
        } else {
          window.getSelection()?.removeAllRanges();
        }
        return;
      }
      if (event.metaKey || ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph")) ||
        (Array.from(event.key).length !== 1 && event.key !== "Dead" && event.key !== "Process")) return;
      if (isTextField(target) || target.closest("button, a, summary") || (onTab && event.key === " ")) return;
      // Move focus before the browser inserts the character, preserving native editing and undo.
      field.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isActive, isVisible]);

  return (
    <section className="agent-window" aria-label="Agent" data-active={isActive && isVisible}>
      <Transcript key={chat.id ?? "draft"} ref={transcript} messages={messages} data={chat.data} live={live} stopping={chat.stopping} sending={chat.operation === "sending"} visible={isVisible} stopTurn={()=>void chat.stop()}
        onOlder={async () => { if (chat.id) await client.older(chat.id); }} onError={chat.setError}
        activeSignInFailure={chat.authFailure || undefined} />
      <ChatComposer chat={chat} input={input} visible={isVisible} onSignIn={chat.signIn} onRecent={(session) => {
        if (chat.selectRecent(session)) return true;
        windowApi.open(sessionRecord(session.id));
        return false;
      }}>
        {chat.provider && (chat.signedOut || chat.authFailure) && (
          <SignInCard name={providerName(chat.provider)} signedIn={chat.authState === "signed_in"}
            disabled={!chat.ready} onSignIn={chat.signIn} onRetry={chat.canRetryPrompt ? chat.retryPrompt : undefined} />
        )}
        {!!chat.data?.queued.length && <div className="agent-interactions scroll-y">
          <section className="agent-interaction" aria-label="Queued follow-ups">
            <h3>Queued follow-ups ({chat.data.queued.length})</h3>
            {chat.data.queued.map(item => <div key={item.clientMessageId} className="agent-actions">
              <span className="agent-queued-text">{item.text || item.attachments?.map(file => file.name).join(", ")}</span>
              <Button disabled={!live} onClick={() => void chat.queueAction(item.clientMessageId)}>Remove</Button>
            </div>)}
            {!chat.busy && <Button variant="primary" disabled={!live} onClick={() => void chat.queueAction()}>Send next</Button>}
          </section>
        </div>}
        {!!pending.length && <div className="agent-request-review">
          <Button variant="ghost" onClick={()=>transcript.current?.reviewRequest()}>{pending.length === 1 ? "Review request" : `Review requests (${pending.length})`}</Button>
        </div>}
      </ChatComposer>
    </section>
  );
}

export function createAgentWindow(homeDirectory: string, client: AgentClient) {
  const definition = defineWindow<AgentState>({
    kind: "agent",
    version: 1,
    title: "Agent",
    attention: state => state.mode === "session" ? agentAttention(client, state.sessionId) : undefined,
    // Allow a full draft and pending slash command, including JSON escaping.
    maxStateKiB: 2048,
    Component: props => <AgentWindow {...props} homeDirectory={homeDirectory}
      sessionRecord={(sessionId): WindowRecord => definition.create({ mode: "session", sessionId })} />,
    readState(value) {
      if (!isObject(value)) return;
      const pending = readPending(value.pending);
      if (value.pending !== undefined && !pending) return;
      const attachments = readAttachments(value.attachments);
      if (!attachments) return;
      const draft = value.draft ?? "";
      if (typeof draft !== "string" || draft.length > MAX_PROMPT_CHARS) return;
      if (value.mode === "session" && typeof value.sessionId === "string" &&
        value.sessionId.length > 0 && value.sessionId.length <= 128) {
        return { mode: "session", sessionId: value.sessionId, draft, ...(attachments.length && { attachments }), ...(pending && { pending }) };
      }
      if (value.mode === "setup" &&
        (value.provider === undefined || (typeof value.provider === "string" && value.provider.length <= 128)) &&
        (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length > 0 && value.cwd.length <= 32768))) {
        return {
          mode: "setup",
          draft, ...(attachments.length && { attachments }), ...(pending && { pending }),
          ...(typeof value.model === "string" && value.model.length <= 128 ? { model: value.model } : {}),
          ...(typeof value.effort === "string" && value.effort.length <= 128 ? { effort: value.effort } : {}),
          ...(typeof value.speed === "string" && value.speed.length <= 128 ? { speed: value.speed } : {}),
          ...(typeof value.agentMode === "string" && value.agentMode.length <= 128 ? { agentMode: value.agentMode } : {}),
          ...(typeof value.permissions === "string" && value.permissions.length <= 128 ? { permissions: value.permissions } : {}),
          ...(value.provider !== undefined ? { provider: value.provider } : {}),
          cwd: typeof value.cwd === "string" ? value.cwd : homeDirectory,
        };
      }
    },
  });
  return definition;
}
