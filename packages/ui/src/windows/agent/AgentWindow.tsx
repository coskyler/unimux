import { useEffect, useRef } from "react";
import { LOCAL_HOST } from "@unimux/daemon-protocol";
import { hostRef, peerIssue, readHostId, type HostRegistry } from "../../agentClient/hosts";
import { useHostView } from "../../agentClient/HostContext";
import { Providers } from "../../providers/Providers";
import { agentAttention } from "./attention";
import { AgentClientContext, useAgentClient } from "../../agentClient/context";
import { isSelectAll, isTextField } from "../../keyboard";
import { isWindowInputTarget } from "../inputTarget";
import { useWindowFileIntake } from "../fileIntake";
import { useWindowApi } from "../api";
import { defineWindow, isObject, type WindowProps, type WindowRecord } from "../registry";
import { focusDraftEnd, insertDraftText } from "./composerInput";
import { HostPicker } from "./HostPicker";
import { ChatView } from "./ChatView";
import { readAgentState } from "./agentState";
import { newAgentSetup, useAgentChat, type AgentSetup, type AgentState } from "./useAgentChat";

function AgentWindow({ savedState, setSavedState, runTask, isVisible, isActive, homeDirectory, sessionRecord, changeHost }: WindowProps<AgentState> & {
  homeDirectory?: string;
  changeHost(id: string): void;
  sessionRecord(sessionId: string): WindowRecord;
}) {
  const client = useAgentClient();
  const windowApi = useWindowApi();
  const chat = useAgentChat({ savedState, setSavedState, runTask }, homeDirectory, changeHost);
  useWindowFileIntake({ dropLabel: "Drop files to attach", accept: chat.attachmentTypes, onReject: () => chat.setError("This provider does not support that file type."), enabled: chat.canAttach, receive: files => void chat.receiveAttachments(files) });
  const input = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const focused = useRef(false);

  useEffect(() => {
    if (!isActive || !isVisible || focused.current || savedState.mode !== "setup") return;
    const frame = requestAnimationFrame(() => {
      focused.current = true;
      if (input.current && document.activeElement === document.body) focusDraftEnd(input.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [isActive, isVisible, savedState.mode]);

  useEffect(() => {
    const field = input.current;
    const panel = field?.closest<HTMLElement>(".window-host");
    if (!isActive || !isVisible || !field || !panel) return;

    const paneTarget = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || event.defaultPrevented || target.closest("dialog, [role=dialog], [role=menu]")) return;
      if (isWindowInputTarget(panel, target)) return target;
    };
    const acceptsText = (target: HTMLElement) => !isTextField(target) && !target.closest('button, a, summary, [role="button"]');

    const onKeyDown = (event: KeyboardEvent) => {
      const target = paneTarget(event);
      if (!target) return;
      const list = messages.current?.parentElement;
      if (list && !event.isComposing && (target === document.body || target === list || target === messages.current ||
          (target === field && !field.value) || (list.contains(target) && target.matches(".scroll-x"))) &&
          !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        list.scrollBy({top:event.key === "ArrowUp" ? -40 : 40, behavior:"instant"});
        return;
      }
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
      if (field.disabled || !acceptsText(target)) return;
      const onTab = target.matches('[role="tab"]');
      if (event.key === "Backspace" || event.key === "Delete") {
        if (!field.value || event.isComposing) return;
        // A selected tab also uses these keys to close. The active draft owns this edit.
        if (onTab) event.stopPropagation();
        focusDraftEnd(field);
        return;
      }
      if (event.metaKey || ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph")) ||
        (Array.from(event.key).length !== 1 && event.key !== "Dead" && event.key !== "Process")) return;
      if (onTab && event.key === " ") return;
      // Move focus before the browser inserts the character, preserving native editing and undo.
      focusDraftEnd(field);
    };
    const onPaste = (event: ClipboardEvent) => {
      const target = paneTarget(event);
      const data = event.clipboardData;
      if (!target || !acceptsText(target) || field.disabled || !data || data.files.length) return;
      const text = data.getData("text/plain");
      if (!text) return;
      if (insertDraftText(field, text)) event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("paste", onPaste);
    };
  }, [isActive, isVisible]);

  return <ChatView chat={chat} input={input} messages={messages} isVisible={isVisible} isActive={isActive}
    savedState={savedState} setSavedState={setSavedState} runTask={runTask}
    hostControl={<HostPicker chat={chat} visible={isVisible} />}
    onRecent={session => {
      if (chat.selectRecent(session)) return true;
      windowApi.open(sessionRecord(session.id));
      return false;
    }} />;
}

type AgentTab = AgentState & { hostId?: string };

export function createAgentWindow(hosts: HostRegistry) {
  const clientFor = (state: AgentTab) => hosts.client(state.hostId ?? LOCAL_HOST);
  const definition = defineWindow<AgentTab>({
    kind: "agent",
    keepMounted: true,
    version: 1,
    title: "Agent",
    getTitle: state => state.mode === "session" ? clientFor(state).getSession(state.sessionId).data?.session.title : undefined,
    subscribeTitle: (state, change) => state.mode === "session" ? clientFor(state).follow(state.sessionId, change) : () => {},
    session: state => state.mode === "session" ? { hostId: state.hostId ?? LOCAL_HOST, id: state.sessionId } : undefined,
    attention: state => state.mode === "session" ? agentAttention(clientFor(state), state.sessionId) : undefined,
    maxStateKiB: null,
    Component: function HostedAgent(props) {
      useHostView();
      const client = clientFor(props.savedState);
      const { hostId } = client;
      // An in-flight save from a retiring composer may only update its own host.
      const agent = <AgentWindow key={hostId} {...props} homeDirectory={hosts.home(hostId)}
        setSavedState={update => props.setSavedState(current => (current.hostId ?? LOCAL_HOST) === hostId
          ? { ...update(current), ...hostRef(hostId) } : current)}
        changeHost={next => {
          if (next !== LOCAL_HOST && peerIssue(hosts.peer(next))) return;
          props.setSavedState(current => {
            if (current.mode !== "setup" || current.pending || current.attachments?.length || (current.hostId ?? LOCAL_HOST) !== hostId) return current;
            return { ...hostRef(next), ...newAgentSetup(hosts.client(next), hosts.home(next)), draft: current.draft ?? "" };
          });
        }}
        sessionRecord={sessionId => definition.create({ ...hostRef(hostId), mode: "session", sessionId })} />;
      if (hostId === LOCAL_HOST) return agent;
      return <AgentClientContext key={hostId} value={client}><Providers>{agent}</Providers></AgentClientContext>;
    },
    readState(value) {
      if (!isObject(value)) return;
      const hostId = readHostId(value.hostId);
      if (!hostId) return;
      const state = readAgentState(value);
      return state && { ...state, ...hostRef(hostId) };
    },
  });
  function newWindow(source?: WindowRecord, inheritedHost = LOCAL_HOST): WindowRecord | Promise<WindowRecord> {
    const state = definition.read(source);
    const hostId = state?.hostId ?? inheritedHost;
    const client = hosts.client(hostId);
    const create = (config?: Omit<AgentSetup, "mode">) =>
      definition.create({ ...hostRef(hostId), ...newAgentSetup(client, hosts.home(hostId), config) });
    if (state?.mode !== "session") return create(state);
    const session = () => client.getSession(state.sessionId).data?.session;
    const current = session();
    if (current) return create(current);
    // A restored tab can be split before its first session snapshot arrives.
    return client.waitUntilSubscribed(state.sessionId).then(release => {
      try { return create(session()); }
      finally { release(); }
    }, () => create());
  }

  return { ...definition, newWindow };
}
