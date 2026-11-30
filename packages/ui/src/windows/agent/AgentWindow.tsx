import { useEffect, useRef } from "react";
import { MAX_PROMPT_CHARS } from "@unimux/agent-protocol/constants";
import { useAgentClient } from "../../agentClient/context";
import { isSelectAll, isTextField } from "../../keyboard";
import { useOpenWindow } from "../openWindow";
import { defineWindow, isObject, type WindowProps } from "../registry";
import { ChatComposer } from "./ChatComposer";
import { InteractionCard } from "./InteractionCard";
import { SignInCard } from "./ProviderSignIn";
import { Transcript } from "./Transcript";
import { providerName, readPending, useAgentChat, type AgentState } from "./useAgentChat";
import "./agent.css";

function AgentWindow({ savedState, setSavedState, runTask, isVisible, isActive }: WindowProps<AgentState>) {
  const client = useAgentClient();
  const openWindow = useOpenWindow();
  const chat = useAgentChat({ savedState, setSavedState, runTask });
  const input = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const pending = chat.data?.pending ?? [];
  const live = chat.ready && chat.session?.phase === "ready";
  const status = chat.data?.settlementPending ? "Saving turn…" : chat.stopping ? "Stopping…" :
    chat.operation === "sending" && !chat.busy ? "Sending…" :
    chat.busy && !pending.length && live ? "Working…" : undefined;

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
      <Transcript key={chat.id ?? "draft"} messages={messages} data={chat.data} live={live} status={status}
        onOlder={async () => { if (chat.id) await client.older(chat.id); }} onError={chat.setError}
        activeSignInFailure={chat.authFailure || undefined} />
      <ChatComposer chat={chat} input={input} visible={isVisible} onSignIn={chat.signIn} onRecent={(session) => {
        if (chat.selectRecent(session)) return true;
        openWindow(agentWindow.create({ mode: "session", sessionId: session.id }));
        return false;
      }}>
        {chat.provider && (chat.signedOut || chat.authFailure) && (
          <SignInCard name={providerName(chat.provider)} signedIn={chat.authState === "signed_in"}
            disabled={!chat.ready} onSignIn={chat.signIn} onRetry={chat.canRetryPrompt ? chat.retryPrompt : undefined} />
        )}
        {chat.id && pending.length > 0 && (
          <div className="agent-interactions">
            {pending.map((request) => <InteractionCard key={request.id} sessionId={chat.id!} request={request} online={live} />)}
          </div>
        )}
      </ChatComposer>
    </section>
  );
}

export const agentWindow = defineWindow<AgentState>({
  kind: "agent",
  version: 1,
  title: "Agent",
  // Allow a full draft and pending slash command, including JSON escaping.
  maxStateKiB: 2048,
  Component: AgentWindow,
  readState(value) {
    if (!isObject(value)) return;
    const pending = readPending(value.pending);
    if (value.pending !== undefined && !pending) return;
    const draft = value.draft ?? "";
    if (typeof draft !== "string" || draft.length > MAX_PROMPT_CHARS) return;
    if (value.mode === "session" && typeof value.sessionId === "string" &&
      value.sessionId.length > 0 && value.sessionId.length <= 128) {
      return { mode: "session", sessionId: value.sessionId, draft, ...(pending && { pending }) };
    }
    if (value.mode === "setup" &&
      (value.provider === undefined || (typeof value.provider === "string" && value.provider.length <= 128)) &&
      (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length <= 32768))) {
      return {
        mode: "setup",
        draft, ...(pending && { pending }),
        ...(typeof value.model === "string" && value.model.length <= 128 ? { model: value.model } : {}),
        ...(typeof value.effort === "string" && value.effort.length <= 128 ? { effort: value.effort } : {}),
        ...(typeof value.speed === "string" && value.speed.length <= 128 ? { speed: value.speed } : {}),
        ...(typeof value.agentMode === "string" && value.agentMode.length <= 128 ? { agentMode: value.agentMode } : {}),
        ...(typeof value.permissions === "string" && value.permissions.length <= 128 ? { permissions: value.permissions } : {}),
        ...(value.provider !== undefined ? { provider: value.provider } : {}),
        ...(value.cwd !== undefined ? { cwd: value.cwd } : {}),
      };
    }
  },
});
