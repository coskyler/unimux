import { AttachmentStrip } from "./AttachmentPreview";
import type { Delivery, SessionSummary } from "@unimux/agent-protocol";
import { ArrowUp, Folder, Paperclip, Play, Square, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { useAgentClient } from "../../agentClient/context";
import { Button, IconButton } from "../../design/Button";
import { Connections } from "./Connections";
import { ContextMeter, type useSessionTelemetry } from "./ContextMeter";
import { ComposerOptions } from "./ComposerOptions";
import { above } from "../../design/ChoicePicker";
import type { PopupAnchor } from "../../design/PopupMenu";
import { RecentSessions } from "./RecentSessions";
import { parseSlash, SlashAutocomplete, useSlashCommands, type SlashCommand } from "./SlashAutocomplete";
import { directoryName, providerName, type useAgentChat } from "./useAgentChat";

type Chat = ReturnType<typeof useAgentChat>;

function fitInput(field: HTMLTextAreaElement) {
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
}

export function ChatComposer({ chat, telemetry, input, visible, onRecent, onSignIn, children }: {
  chat: Chat;
  telemetry: ReturnType<typeof useSessionTelemetry>;
  input: RefObject<HTMLTextAreaElement | null>;
  visible: boolean;
  onRecent(session: SessionSummary): boolean;
  onSignIn(): void;
  children?: ReactNode;
}) {
  const client = useAgentClient();
  const [popup, setPopup] = useState<PopupAnchor>();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [selected, setSelected] = useState<number>();
  const [commandError, setCommandError] = useState<string>();
  const slashId = useId();
  const closePopup = useCallback(() => setPopup(undefined), []);
  const closed = chat.data?.session.status === "closed";
  const live = chat.ready && chat.session?.phase === "ready";
  const folderName = chat.cwd === chat.homeDirectory ? "~" : chat.cwd ? directoryName(chat.cwd) : undefined;
  const provider = chat.provider ? providerName(chat.provider) : "Provider";
  const slash = parseSlash(chat.draft);
  const catalog = useSlashCommands({
    provider: chat.provider, sessionId: chat.id, cwd: chat.cwd, canSignIn: chat.canSignIn,
    enabled: visible && chat.ready && !!slash,
  });
  const options = catalog.commands.filter(({ name }) => name.toLowerCase().startsWith(slash?.name ?? ""));
  const command = catalog.commands.find(({ name }) => name.toLowerCase() === slash?.name);
  const showSlash = visible && focused && !popup && !!slash?.picking && dismissed !== chat.draft;
  const active = selected === undefined || !options.length ? undefined : selected % options.length;
  const canSubmit = command?.source === "app"
    ? !chat.operation && (!chat.unconfirmed || command.id !== "folder") && (command.id === "help" || chat.ready)
    : !closed && chat.canSend;
  const noOptions = catalog.loading ? "Loading provider commands…" :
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

  function submit(delivery?: Delivery) {
    if (!canSubmit) return;
    if (!slash) {
      chat.sendDraft(chat.draft.trimStart().startsWith("/") ? { literal: true } : undefined, delivery);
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
      } else if (command.id === "resume") {
        edit("");
        if (input.current) setPopup(above(input.current));
      } else if (command.id === "folder") {
        edit("");
        void chat.chooseFolder();
      } else {
        edit("");
        onSignIn();
      }
      return;
    }
    setDismissed(chat.draft);
    chat.sendDraft({ command: { id: command.id, args: slash.args } }, delivery === "steer" ? "queue" : delivery);
  }

  return (
    <div className="agent-dock">
      <div className="agent-lane">
        {children}
        {(chat.notice || chat.error || chat.unconfirmed || chat.withdrawal || commandError) && (
          <div className="agent-feedback scroll-y">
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
            {chat.withdrawal && !chat.operation && <Button disabled={!chat.ready} onClick={() => void chat.restoreQueued()}>Retry return to composer</Button>}
            {chat.unconfirmed && !chat.operation && <Button disabled={!chat.ready} onClick={chat.retrySend}>Retry send</Button>}
          </div>
        )}
        {chat.rateLimitFailure && chat.canRetryPrompt && <div className="agent-failure agent-retry-card"><span>Choose another available model or retry when your limit resets.</span><Button onClick={chat.retryPrompt}>Retry</Button></div>}
        <form className="agent-composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          {showSlash && <SlashAutocomplete id={slashId} options={options} active={active} provider={provider}
            empty={noOptions} onSelect={pick} />}
          <AttachmentStrip files={chat.attachments} disabled={!!chat.unconfirmed} online={chat.ready} onRemove={chat.removeAttachment}/>
          <textarea className="scroll-y scroll-isolated" ref={input} aria-label="Message" placeholder="Message…" rows={1} value={chat.draft}
            aria-autocomplete="list" aria-controls={showSlash ? slashId : undefined}
            aria-activedescendant={showSlash && active !== undefined ? `${slashId}-${active}` : undefined}
            disabled={!!chat.withdrawal} onChange={(event) => edit(event.currentTarget.value)}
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
                submit(chat.canSteer && (event.metaKey || event.ctrlKey) && !slash ? "steer" : undefined);
              }
            }} />
          <div className="agent-composer-tools">
            {!!chat.mimeTypes.length && <IconButton aria-label="Attach files" title="Attach images or supported documents"
              disabled={!chat.canAttach}
              onClick={() => void chat.chooseAttachments()}><Paperclip size={16} /></IconButton>}
            <ComposerOptions chat={chat} telemetry={telemetry} visible={visible} focus={() => input.current?.focus({ preventScroll: true })}>
            {(chat.model || chat.settings.model) && <>
              <ContextMeter sessionId={chat.id} state={telemetry}/>
              <Connections key={JSON.stringify([chat.provider, chat.cwd, chat.id])} provider={chat.provider}
                cwd={chat.cwd} sessionId={chat.id} ready={chat.ready} visible={visible}/>
            </>}
            </ComposerOptions>
            {!closed && <>
              {chat.canSteer && canSubmit && !slash && <Button variant="secondary" onClick={() => submit("steer")} title="Send guidance to the active turn">Steer</Button>}
              {chat.busy && chat.data?.session.turnId && <IconButton variant="secondary" className="agent-turn-button" title="Stop" aria-label="Stop"
                disabled={!live || chat.stopping || chat.data?.settlementPending} onClick={() => void chat.stop()}>
                <Square size={13} fill="currentColor" aria-hidden="true" />
              </IconButton>}
            </>}
            {folderName && <Button variant="ghost" className="agent-control agent-folder"
              title={folderName} aria-label={`Folder: ${folderName}`}
              disabled={!chat.setup || !chat.ready || !!chat.operation || chat.attaching || !!chat.unconfirmed}
              onClick={() => void chat.chooseFolder()}>
              <Folder size={14} aria-hidden="true" />
              <span className="agent-control-label">{folderName}</span>
            </Button>}
            {closed ? (
              <IconButton variant="primary" className="agent-turn-button" title="Resume session" aria-label="Resume session"
                disabled={!live || !!chat.operation} onClick={() => void chat.resume()}><Play size={14} aria-hidden="true" /></IconButton>
            ) : (!chat.busy || canSubmit) && (
              <IconButton variant="primary" type="submit" className="agent-turn-button agent-send-button" title={chat.busy || chat.data?.queued.length ? "Queue follow-up" : "Send"}
                aria-label={chat.busy || chat.data?.queued.length ? "Queue follow-up" : "Send"} disabled={!canSubmit}>
                <ArrowUp size={16} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </form>
        {popup && (
          <RecentSessions anchor={popup} onClose={closePopup} onSelect={(session) => {
            if (onRecent(session)) input.current?.focus({ preventScroll: true });
          }} />
        )}
      </div>
    </div>
  );
}
