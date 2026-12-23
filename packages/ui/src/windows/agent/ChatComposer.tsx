import { preserveEditorFocus, TouchControls } from "../../design/touch";
import { Tooltip } from "../../design/Tooltip";
import { AttachmentStrip } from "./AttachmentPreview";
import { parseSlash, type AppCommandAction, type Delivery, type SessionSummary } from "@unimux/daemon-protocol";
import { ArrowUp, ArrowUpRight, Folder, Paperclip, Play, Square } from "lucide-react";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { useAgentClient } from "../../agentClient/context";
import { agentShortcuts as shortcuts } from "./shortcuts";
import { bindingLabel } from "../../shortcuts/commands";
import { useWindowCommands } from "../commands";
import { isMac } from "../../keyboard";
import { Button, IconButton } from "../../design/Button";
import { ContextMeter, type useSessionTelemetry } from "./ContextMeter";
import { ComposerOptions, useComposerOptions } from "./ComposerOptions";
import { above, type PopupAnchor } from "../../design/PopupMenu";
import { FolderPicker } from "./FolderPicker";
import { RecentSessions } from "./RecentSessions";
import { SlashAutocomplete, useSlashCommands } from "./SlashAutocomplete";
import { lookupCommand, searchCommands, type DraftIntent, type SlashCommand } from "./commandCatalog";
import { directoryName, type useAgentChat } from "./useAgentChat";

type Chat = ReturnType<typeof useAgentChat>;
type ComposerPopup = { kind: "folder" | "resume"; anchor: PopupAnchor };

function fitInput(field: HTMLTextAreaElement) {
  // Measuring the live field at zero height clamps the transcript on every keystroke.
  const mirror = field.cloneNode(false) as HTMLTextAreaElement;
  mirror.value = field.value;
  mirror.removeAttribute("id");
  mirror.setAttribute("aria-hidden", "true");
  Object.assign(mirror.style, {position:"absolute", visibility:"hidden", height:"0px", width:field.offsetWidth+"px"});
  field.after(mirror);
  field.style.height = `${mirror.scrollHeight}px`;
  mirror.remove();
}

export function ChatComposer({ chat, telemetry, input, visible, onRecent, onSignIn, hostControl, inlineConnection, optionRowSlots, children }: {
  chat: Chat;
  telemetry: ReturnType<typeof useSessionTelemetry>;
  input: RefObject<HTMLTextAreaElement | null>;
  visible: boolean;
  onRecent(session: SessionSummary): boolean;
  onSignIn(): void;
  hostControl?: ReactNode;
  inlineConnection: boolean;
  optionRowSlots?: number;
  children?: ReactNode;
}) {
  const client = useAgentClient();
  const [popup, setPopup] = useState<ComposerPopup>();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [commandError, setCommandError] = useState<string>();
  const slashId = useId();
  const closePopup = useCallback(() => setPopup(undefined), []);
  const closed = chat.data?.session.status === "closed";
  const live = chat.ready && chat.session?.phase === "ready";
  const hasModel = !!(chat.model || chat.settings.model);
  const folderName = chat.cwd && chat.cwd === chat.homeDirectory ? "~" : chat.cwd ? directoryName(chat.cwd) : undefined;
  const provider = chat.loginId ? chat.selectedProvider?.name ?? "Provider" : "Provider";
  const slash = chat.draftIntent && "literal" in chat.draftIntent ? undefined : parseSlash(chat.draft);
  const focus = () => input.current?.focus({ preventScroll: true });
  const touch = useContext(TouchControls);
  const controller = useComposerOptions(chat, visible, touch ? undefined : focus);
  const catalog = useSlashCommands({
    loginId: chat.loginId, sessionId: chat.id, cwd: chat.cwd, canSignIn: chat.canSignIn,
    actions: controller.commands,
    enabled: visible && chat.ready && !!slash,
  });
  // Allocate spellings before hiding unavailable controls so a native command can't take their place.
  const commands = slash ? catalog.commands.filter(entry => {
    if (entry.kind !== "action") return true;
    if (entry.action === "option") return controller.controls.some(c => c.option.id === entry.optionId && !c.unavailable);
    return entry.action !== "connections" || hasModel;
  }) : [];
  const options = slash ? searchCommands(commands, slash.name) : [];
  const remembered = chat.draftIntent && "key" in chat.draftIntent ? chat.draftIntent.key : undefined;
  const command = remembered ? commands.find(candidate => candidate.key === remembered) : lookupCommand(commands, slash?.name);
  const showSlash = visible && focused && !popup && !!slash?.picking && dismissed !== chat.draft;
  const selectedIndex = options.findIndex(option => option.key === selected);
  const active = selectedIndex < 0 ? undefined : selectedIndex;
  const localReady = chat.ready && !chat.operation && !chat.attaching && !chat.withdrawal;
  const canChooseFolder = localReady && !chat.unconfirmed && !!chat.setup && !!chat.cwd;
  const showRetry = !chat.operation && (chat.unconfirmed || chat.withdrawal);
  const notice = chat.notice ?? (inlineConnection && !chat.ready ? chat.connection.error ?? "Connecting to the daemon…" : undefined);
  function openCommandPopup(kind: ComposerPopup["kind"]) {
    if (!input.current) return;
    edit("");
    setPopup({ kind, anchor: above(input.current) });
  }
  type Action = { enabled: boolean; run(): void; runOnPick?: boolean };
  function controlAction(activate: (element: HTMLElement) => void): Action {
    return {
      enabled: !controller.disabled && !chat.withdrawal,
      runOnPick: true,
      run() {
        if (!input.current) return;
        edit("");
        activate(input.current);
      },
    };
  }
  const actions: Record<AppCommandAction, Action> = {
    model: controlAction(controller.model),
    connections: controlAction(controller.connections),
    help: { enabled: !chat.operation, run: () => { edit("/"); focus(); } },
    resume: { enabled: localReady && !chat.unconfirmed, run: () => openCommandPopup("resume") },
    folder: { enabled: canChooseFolder, run: () => openCommandPopup("folder") },
    login: { enabled: localReady && chat.canSignIn, run: () => { edit(""); onSignIn(); } },
    freshChat: { enabled: chat.canFreshChat, run: () => {
      if (chat.attachments.length) { setCommandError("Remove attachments before clearing the conversation."); return; }
      if (chat.freshChat()) { setDismissed(undefined); setSelected(undefined); setCommandError(undefined); closePopup(); focus(); }
    } },
  };
  function actionFor(command: Extract<SlashCommand, { kind: "action" }>) {
    if (command.action !== "option") return actions[command.action];
    const control = controller.controls.find(({ option }) => option.id === command.optionId);
    return control && controlAction(control.activate);
  }
  const canSubmit = command?.kind === "action" ? !!actionFor(command)?.enabled : !closed && chat.canSend && (!slash || !!command || !catalog.loading);
  const delivery = chat.draftDelivery(!!slash);
  const localCommand = command?.kind === "action";
  const SubmitIcon = chat.busy && !localCommand ? ArrowUpRight : ArrowUp;
  const sendLabel = localCommand ? "Run command" : chat.busy ? "Steer" : delivery === "queue" ? "Queue follow-up" : "Send";
  const enterQueues = chat.busy && !localCommand && delivery === "queue";
  const queueKeys = enterQueues ? `${bindingLabel(shortcuts.submit.binding)} or ${bindingLabel(shortcuts.queue.binding)}` : bindingLabel(shortcuts.queue.binding);
  const canQueue = chat.busy && !localCommand && canSubmit;
  const canUsePrimary = canSubmit && (!chat.busy || localCommand || delivery === "steer");
  const canStop = !!(chat.busy && chat.data?.session.turnId && live && !chat.stopping && !chat.data.settlementPending);
  const noOptions = catalog.loading ? "Loading provider commands…" :
    catalog.unavailable ? "Provider commands are unavailable." : "No matching commands.";

  useEffect(() => {
    if (!visible || (popup?.kind === "folder" && !canChooseFolder)) closePopup();
  }, [closePopup, visible, popup, canChooseFolder]);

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

  function edit(text: string, intent?: DraftIntent) {
    setSelected(undefined);
    setDismissed(undefined);
    setCommandError(undefined);
    chat.setDraft(text, intent);
  }

  function pick(option: SlashCommand, completeOnly = false) {
    if (!completeOnly && option.kind === "action") {
      const action = actionFor(option);
      if (action?.runOnPick && action.enabled) return action.run();
    }
    const text = `/${option.invocation}${option.argumentHint ? " " : ""}`;
    edit(text, chat.scope ? { scope: chat.scope, key: option.key, name: option.invocation.toLowerCase() } : undefined);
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
    if (command.kind === "action") {
      if (slash.args) {
        setCommandError(`/${command.invocation} takes no arguments.`);
      } else actionFor(command)?.run();
      return;
    }
    setDismissed(chat.draft);
    chat.sendDraft({ command: { id: command.id } }, delivery);
  }

  useWindowCommands(shortcuts, {
    submit: { run: () => submit() },
    queue: { when: () => canQueue, run: () => submit("queue") },
    stop: { when: () => canStop, run: chat.stop },
    clearDraft: {
      when: () => {
        const field = input.current;
        if (!field || field.disabled || !field.value) return false;
        return isMac || (!window.getSelection()?.toString() &&
          (document.activeElement !== field || field.selectionStart === field.selectionEnd));
      },
      run: () => {
        const field = input.current;
        if (!field) return;
        field.focus({ preventScroll: true });
        field.select();
        document.execCommand("delete");
      },
    },
  }, input);

  const modelControls = <ComposerOptions chat={chat} visible={visible} controller={controller} slots={optionRowSlots}/>;
  const actionButtons = <>
    {!!chat.attachmentTypes.length && <Tooltip touchContent="Attach files">
      <IconButton aria-label="Attach files" className="agent-control" disabled={!chat.canAttach}
        onClick={() => void chat.chooseAttachments()}><Paperclip size={16} /></IconButton>
    </Tooltip>}
    {optionRowSlots === undefined && modelControls}
    {hostControl}
    {folderName && <Tooltip touchContent={chat.cwd ?? folderName}>
      <Button variant="ghost" size="compact" className="agent-control agent-folder"
        aria-label={`Folder: ${folderName}`} aria-haspopup="dialog" aria-expanded={popup?.kind === "folder"}
        disabled={!canChooseFolder} onClick={event =>
          setPopup(popup?.kind === "folder" ? undefined : { kind: "folder", anchor: above(event.currentTarget) })}>
        <Folder size={14} aria-hidden="true" />
        <span className="agent-control-label">{folderName}</span>
      </Button>
    </Tooltip>}
    {hasModel && <ContextMeter state={telemetry}/>}
    {chat.busy && <>
      <Tooltip content={`Stop (${bindingLabel(shortcuts.stop.binding)})`} touchContent="Stop">
        <IconButton className="agent-turn-button" aria-label="Stop"
          disabled={!canStop} onClick={() => void chat.stop()}>
          <Square size={13} fill="currentColor" aria-hidden="true" />
        </IconButton>
      </Tooltip>
      <Tooltip content={`Queue follow-up (${queueKeys})`} touchContent="Queue follow-up">
        <IconButton className="agent-turn-button" aria-label="Queue follow-up"
          disabled={!canQueue} onClick={() => submit("queue")}>
          <ArrowUp size={16} aria-hidden="true" />
        </IconButton>
      </Tooltip>
    </>}
    {closed && !localCommand ? (
      <Tooltip touchContent="Resume session">
        <IconButton className="agent-turn-button" aria-label="Resume session"
          disabled={!live || !!chat.operation} onClick={() => void chat.resume()}><Play size={14} aria-hidden="true" /></IconButton>
      </Tooltip>
    ) : (
      <Tooltip content={enterQueues ? "Steering unavailable for this turn" : `${sendLabel} (${bindingLabel(shortcuts.submit.binding)})`}
        touchContent={enterQueues ? undefined : sendLabel}>
        <IconButton type="submit" className="agent-turn-button agent-send-button"
          aria-label={sendLabel} disabled={!canUsePrimary}>
          <SubmitIcon size={16} aria-hidden="true" />
        </IconButton>
      </Tooltip>
    )}
  </>;

  return (
    <div className="agent-dock">
      <div className="agent-lane">
        {children}
        {(notice || chat.error || showRetry || commandError) && (
          <div className="agent-feedback scroll-y">
            {notice && <span role="status">{notice}</span>}
            {chat.retryModels && <Button onClick={chat.retryModels}>Retry models</Button>}
            {chat.error && <span role="alert">{chat.error}</span>}
            {commandError && <span role="alert">{commandError}</span>}
            {commandError && !command && chat.canSend && <Button onClick={() => {
              setCommandError(undefined);
              chat.sendDraft({ literal: true });
            }}>Send as text</Button>}
            {inlineConnection && chat.connection.phase === "offline" && <Button onClick={client.retry}>Reconnect</Button>}
            {chat.id && chat.session?.phase === "error" && chat.ready &&
              <Button onClick={() => client.retrySession(chat.id!)}>Retry loading</Button>}
            {chat.session?.phase === "missing" && <Button onClick={chat.resetMissing}>New chat</Button>}
            {showRetry && chat.withdrawal && <Button disabled={!chat.ready} onClick={() => void chat.restoreQueued()}>Retry return to composer</Button>}
            {showRetry && chat.unconfirmed && <Button disabled={!chat.ready} onClick={chat.retrySend}>Retry send</Button>}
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
                setSelected(options[active === undefined ? (step === 1 ? 0 : options.length - 1) :
                  (active + step + options.length) % options.length]!.key);
              } else if (showSlash && options.length && (event.key === "Tab" && !event.shiftKey ||
                  event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && (active !== undefined || !command))) {
                event.preventDefault();
                if (!event.repeat) pick(options[active ?? 0]!, event.key === "Tab");
              }
            }} />
          <div className="agent-composer-tools" onMouseDown={touch ? preserveEditorFocus : undefined}
            data-loading={chat.footerLoading || undefined}
            data-sending={chat.ready && chat.operation === "sending" || undefined}>
            {optionRowSlots === undefined ? actionButtons : <>
              <div className="agent-composer-actions">{actionButtons}</div>
              {modelControls}
            </>}
          </div>
        </form>
        {popup?.kind === "folder" && visible && canChooseFolder && chat.cwd &&
          <FolderPicker anchor={popup.anchor} current={chat.cwd} onClose={closePopup}
            onSelect={cwd => { closePopup(); chat.selectFolder(cwd); if (!touch) focus(); }} />}
        {popup?.kind === "resume" && (
          <RecentSessions anchor={popup.anchor} onClose={closePopup} onSelect={(session) => {
            if (onRecent(session)) input.current?.focus({ preventScroll: true });
          }} />
        )}
      </div>
    </div>
  );
}
