import { useEffect, useRef, useState } from "react";
import { useAgentClient } from "../../agentClient/context";
import { useOpenWindow } from "../openWindow";
import { defineWindow, isObject, type WindowProps } from "../registry";
import { ChatComposer } from "./ChatComposer";
import { InteractionCard } from "./InteractionCard";
import { ProviderSignInDialog, SignInCard } from "./ProviderSignIn";
import { Transcript } from "./Transcript";
import { providerName, useAgentChat, type AgentState } from "./useAgentChat";
import "./agent.css";

function AgentWindow({ savedState, setSavedState, isVisible, isActive }: WindowProps<AgentState>) {
  const client = useAgentClient();
  const openWindow = useOpenWindow();
  const chat = useAgentChat({ savedState, setSavedState });
  const input = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  const [signInTarget, setSignInTarget] = useState<string>();
  const signInState = chat.auth.current?.target === signInTarget ? chat.auth.current?.state : undefined;
  const signInComplete = signInState?.status === "signed_in";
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
    if (signInComplete) setSignInTarget(undefined);
  }, [signInComplete]);

  function openSignIn(target = chat.authFailure ?? "composer") {
    setSignInTarget(target);
    void chat.auth.act({ action: "start" }, target);
  }

  function dismissSignIn(target: string) {
    setSignInTarget(undefined);
    if (signInState?.status === "signing_in") void chat.auth.act({ action: "cancel" }, target);
  }

  return (
    <section className="agent-window" aria-label="Agent">
      <Transcript key={chat.id ?? "draft"} data={chat.data} live={live} status={status}
        onOlder={async () => { if (chat.id) await client.older(chat.id); }} onError={chat.setError}
        signIn={(turnId) => turnId === chat.authFailure && chat.provider && (
          <SignInCard name={providerName(chat.provider)}
            signedIn={chat.auth.current?.target === turnId && chat.auth.current.state.status === "signed_in"}
            disabled={!chat.ready || !chat.canSignIn}
            onSignIn={() => openSignIn(turnId)}
            onRetry={chat.canRetryPrompt ? chat.retryPrompt : undefined} />
        ) || undefined} />
      <ChatComposer chat={chat} input={input} visible={isVisible} onSignIn={openSignIn} onRecent={(session) => {
        if (chat.selectRecent(session)) return true;
        openWindow(agentWindow.create({ mode: "session", sessionId: session.id }));
        return false;
      }}>
        {chat.provider && chat.auth.current?.target === "composer" && (
          <SignInCard name={providerName(chat.provider)} signedIn={chat.auth.current.state.status === "signed_in"}
            disabled={!chat.ready} onSignIn={() => openSignIn("composer")} />
        )}
        {chat.id && pending.length > 0 && (
          <div className="agent-interactions">
            {pending.map((request) => <InteractionCard key={request.id} sessionId={chat.id!} request={request} online={live} />)}
          </div>
        )}
      </ChatComposer>
      {isVisible && chat.provider && signInTarget && !signInComplete && (
        <ProviderSignInDialog name={providerName(chat.provider)} state={signInState}
          online={chat.ready} focusFallback={input}
          onDismiss={() => dismissSignIn(signInTarget)}
          onStart={() => openSignIn(signInTarget)}
          onOpenPage={(url) => client.openSignInPage(url)}
          onCode={(code) => chat.auth.act({ action: "code", code }, signInTarget)} />
      )}
    </section>
  );
}

export const agentWindow = defineWindow<AgentState>({
  kind: "agent",
  version: 1,
  title: "Agent",
  Component: AgentWindow,
  readState(value) {
    if (!isObject(value)) return;
    if (value.mode === "session" && typeof value.sessionId === "string" &&
      value.sessionId.length > 0 && value.sessionId.length <= 128) {
      return { mode: "session", sessionId: value.sessionId };
    }
    if (value.mode === "setup" &&
      (value.provider === undefined || (typeof value.provider === "string" && value.provider.length <= 128)) &&
      (value.cwd === undefined || (typeof value.cwd === "string" && value.cwd.length <= 32768))) {
      return {
        mode: "setup",
        ...(value.provider !== undefined ? { provider: value.provider } : {}),
        ...(value.cwd !== undefined ? { cwd: value.cwd } : {}),
      };
    }
  },
});
