import type { SessionSummary } from "@unimux/agent-protocol";
import { MAX_PROMPT_CHARS } from "@unimux/agent-protocol/constants";
import { ArrowUp, ChevronDown, FolderOpen, History, Play, Square } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { useAgentClient } from "../../agentClient/context";
import { Button, IconButton } from "../../design/Button";
import { PopupMenu, type PopupAnchor } from "../../design/PopupMenu";
import { RecentSessions } from "./RecentSessions";
import { parseSlash, SlashAutocomplete, useSlashCommands, type SlashCommand } from "./SlashAutocomplete";
import { directoryName, providerName, type useAgentChat } from "./useAgentChat";

type Chat = ReturnType<typeof useAgentChat>;

function fitInput(field: HTMLTextAreaElement) {
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
}

export function ChatComposer({ chat, input, visible, onRecent, onSignIn, children }: {
  chat: Chat;
  input: RefObject<HTMLTextAreaElement | null>;
  visible: boolean;
  onRecent(session: SessionSummary): boolean;
  onSignIn(): void;
  children?: ReactNode;
}) {
  const client = useAgentClient();
  const [popup, setPopup] = useState<{ kind: "provider" | "recent"; anchor: PopupAnchor }>();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [selected, setSelected] = useState<number>();
  const [commandError, setCommandError] = useState<string>();
  const slashId = useId();
  const closePopup = useCallback(() => setPopup(undefined), []);
  const closed = chat.data?.session.status === "closed";
  const live = chat.ready && chat.session?.phase === "ready";
  const provider = chat.provider ? providerName(chat.provider) : "Provider";
  const folder = chat.cwd ? directoryName(chat.cwd) : "Choose folder";
  const hasTransport = chat.connection.phase !== "unavailable";
  const canBrowse = hasTransport && !chat.operation;
  const slash = parseSlash(chat.draft);
  const catalog = useSlashCommands({
    provider: chat.provider, sessionId: chat.id, cwd: chat.cwd, canSignIn: chat.canSignIn,
    enabled: visible && chat.ready && !!slash,
  });
  const options = catalog.commands.filter(({ name }) => name.toLowerCase().startsWith(slash?.name ?? ""));
  const command = catalog.commands.find(({ name }) => name.toLowerCase() === slash?.name);
  const showSlash = visible && focused && !popup && !!slash?.picking && dismissed !== chat.draft;
  const active = selected === undefined || !options.length ? undefined : selected % options.length;
  const canSubmit = command?.source === "app" ? command.id === "help" || chat.ready : !closed && chat.canSend;
  const noOptions = catalog.loading ? "Loading provider commands…" : !chat.cwd ? "Choose a folder to see project commands." :
    catalog.unavailable ? "Provider commands are unavailable." : "No matching commands.";

  useEffect(() => {
    if (!visible) closePopup();
  }, [closePopup, visible]);

  useLayoutEffect(() => {
    const field = input.current;
    if (field && visible) fitInput(field);
  }, [chat.draft, input, visible]);

  useLayoutEffect(() => {
    const field = input.current;
    if (!field || !visible) return;
    let width = field.getBoundingClientRect().width;
    const resize = new ResizeObserver(() => {
      const next = field.getBoundingClientRect().width;
      if (next === width) return;
      width = next;
      fitInput(field);
    });
    resize.observe(field);
    return () => resize.disconnect();
  }, [input, visible]);

  function toggle(kind: "provider" | "recent", event: MouseEvent<HTMLButtonElement>) {
    const element = event.currentTarget;
    const bounds = element.getBoundingClientRect();
    setPopup((current) => current?.kind === kind ? undefined : {
      kind, anchor: { element, x: bounds.left, y: bounds.top - 6, placement: "above" },
    });
  }

  function edit(text: string) {
    setSelected(undefined);
    setDismissed(undefined);
    setCommandError(undefined);
    chat.setDraft(text);
  }

  function pick(option: SlashCommand) {
    const text = `/${option.name}${option.argumentHint ? " " : ""}`;
    edit(text);
    setDismissed(text);
    input.current?.focus({ preventScroll: true });
  }

  function submit() {
    if (!canSubmit) return;
    if (!slash) {
      chat.sendDraft(chat.draft.trimStart().startsWith("/") ? { literal: true } : undefined);
      return;
    }
    if (!command) {
      if (catalog.loading) return;
      setDismissed(chat.draft);
      setCommandError(slash.name ? `/${slash.name} is unavailable for ${provider} here.` : "Enter a command name.");
      return;
    }
    if (command.source === "app") {
      if (slash.args) {
        setCommandError(`/${command.name} takes no arguments.`);
      } else if (command.id === "help") {
        edit("/");
        input.current?.focus({ preventScroll: true });
      } else {
        edit("");
        onSignIn();
      }
      return;
    }
    setDismissed(chat.draft);
    chat.sendDraft({ command: { id: command.id, args: slash.args } });
  }

  return (
    <div className="agent-dock">
      <div className="agent-lane">
        {children}
        {(chat.notice || chat.error || chat.unconfirmed || commandError) && (
          <div className="agent-feedback">
            {chat.notice && <span role="status">{chat.notice}</span>}
            {chat.error && <span role="alert">{chat.error}</span>}
            {commandError && <span role="alert">{commandError}</span>}
            {commandError && !command && chat.canSend && <Button onClick={() => {
              setCommandError(undefined);
              chat.sendDraft({ literal: true });
            }}>Send as text</Button>}
            {chat.connection.phase === "offline" && <Button onClick={client.retry}>Reconnect</Button>}
            {chat.id && chat.session?.phase === "error" && chat.ready &&
              <Button onClick={() => client.retrySession(chat.id!)}>Retry loading</Button>}
            {chat.session?.phase === "missing" && <Button onClick={chat.resetMissing}>New chat</Button>}
            {chat.creationUnconfirmed && <Button onClick={chat.startAgain}>Start again</Button>}
            {chat.unconfirmed && <Button disabled={!live || !!chat.operation} onClick={chat.retrySend}>Retry send</Button>}
          </div>
        )}
        <form className="agent-composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          {showSlash && <SlashAutocomplete id={slashId} options={options} active={active} provider={provider}
            empty={noOptions} onSelect={pick} />}
          <textarea ref={input} aria-label="Message" placeholder="Message…" rows={1} value={chat.draft}
            aria-autocomplete="list" aria-controls={showSlash ? slashId : undefined}
            aria-activedescendant={showSlash && active !== undefined ? `${slashId}-${active}` : undefined}
            maxLength={MAX_PROMPT_CHARS} onChange={(event) => edit(event.currentTarget.value)}
            onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setSelected(undefined); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (showSlash && event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setDismissed(chat.draft);
                setSelected(undefined);
              } else if (showSlash && options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setSelected((active === undefined ? (step === 1 ? 0 : options.length - 1) :
                  (active + step + options.length) % options.length));
              } else if (showSlash && options.length && (event.key === "Tab" && !event.shiftKey ||
                  event.key === "Enter" && !event.shiftKey && (active !== undefined || !command))) {
                event.preventDefault();
                pick(options[active ?? 0]!);
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }} />
          <div className="agent-composer-tools">
            <IconButton className="agent-history" title="Recent sessions" aria-label="Recent sessions"
              aria-haspopup="dialog" aria-expanded={popup?.kind === "recent"} disabled={!chat.ready || !!chat.operation || !!chat.unconfirmed}
              onClick={(event) => toggle("recent", event)}>
              <History size={14} aria-hidden="true" />
            </IconButton>
            <div className="agent-context">
              {chat.setup ? (
                <>
                  <Button variant="ghost" className="agent-control agent-provider" aria-label={`Provider: ${provider}`}
                    title={provider} aria-haspopup="menu" aria-expanded={popup?.kind === "provider"}
                    disabled={!chat.ready || !!chat.operation || !chat.providers.some((entry) => entry.available)}
                    onClick={(event) => toggle("provider", event)}>
                    <span>{provider}</span><ChevronDown size={11} aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" className="agent-control agent-folder" aria-label={chat.cwd ? "Change folder" : "Choose folder"}
                    title={chat.cwd || folder} disabled={!canBrowse} onClick={() => void chat.chooseFolder()}>
                    <FolderOpen size={14} aria-hidden="true" /><span>{folder}</span>
                  </Button>
                </>
              ) : (
                <>
                  {chat.provider && <span className="agent-context-label agent-provider" title={provider}>{provider}</span>}
                  {chat.cwd && <span className="agent-context-label agent-folder" title={chat.cwd}>
                    <FolderOpen size={14} aria-hidden="true" /><span>{folder}</span>
                  </span>}
                </>
              )}
            </div>
            {closed ? (
              <IconButton variant="primary" className="agent-turn-button" title="Resume session" aria-label="Resume session"
                disabled={!live || !!chat.operation} onClick={() => void chat.resume()}><Play size={14} aria-hidden="true" /></IconButton>
            ) : chat.busy ? (
              <IconButton variant="secondary" className="agent-turn-button" title="Stop" aria-label="Stop"
                disabled={!live || chat.stopping || chat.data?.settlementPending} onClick={() => void chat.stop()}>
                <Square size={13} fill="currentColor" aria-hidden="true" />
              </IconButton>
            ) : (
              <IconButton variant="primary" type="submit" className="agent-turn-button" title="Send" aria-label="Send" disabled={!canSubmit}>
                <ArrowUp size={16} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </form>
        {popup?.kind === "provider" && (
          <PopupMenu anchor={popup.anchor} onClose={closePopup} actions={chat.providers.filter(({ available }) => available)
            .map(({ id, name }) => ({
              label: name,
              run: () => { chat.setProvider(id); input.current?.focus({ preventScroll: true }); },
            }))} />
        )}
        {popup?.kind === "recent" && (
          <RecentSessions anchor={popup.anchor} onClose={closePopup} onSelect={(session) => {
            if (onRecent(session)) input.current?.focus({ preventScroll: true });
          }} />
        )}
      </div>
    </div>
  );
}
