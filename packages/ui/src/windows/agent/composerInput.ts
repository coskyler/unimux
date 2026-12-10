import { createContext, useLayoutEffect, useRef, type RefObject } from "react";
import { isMac } from "../../keyboard";
import { useWindowCommands } from "../commands";
import type { DraftIntent } from "./commandCatalog";
import type { useAgentChat } from "./useAgentChat";

export const WidgetTextInput = createContext<((frame: HTMLIFrameElement, text: string) => void) | undefined>(undefined);

export function focusDraftEnd(field: HTMLTextAreaElement) {
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
}

export function insertDraftText(field: HTMLTextAreaElement, text: string) {
  focusDraftEnd(field);
  // A native edit updates React and preserves the textarea's undo history.
  return document.activeElement === field && document.execCommand("insertText", false, text);
}

const clearBindings = { clearDraft: "Ctrl+C", undoClear: "CmdOrCtrl+Z", redoClear: "CmdOrCtrl+Shift+Z" };
type Draft = Pick<ReturnType<typeof useAgentChat>, "id" | "scope" | "draft" | "draftIntent" | "unconfirmed" | "withdrawal">;

export function useClearDraftCommands(input: RefObject<HTMLTextAreaElement | null>, draft: Draft, restore: (text: string, intent?: DraftIntent) => void) {
  // WebKit can group native undo across editors. Keep the immediate clear reversible within its own pane.
  const lastClear = useRef<{ text: string; intent?: DraftIntent; undone: boolean } | undefined>(undefined);
  useLayoutEffect(() => { lastClear.current = undefined; }, [draft.id, draft.scope, draft.unconfirmed, draft.withdrawal]);
  useLayoutEffect(() => {
    const last = lastClear.current;
    if (last && draft.draft !== (last.undone ? last.text : "")) lastClear.current = undefined;
  }, [draft.draft]);

  function clear() {
    const field = input.current;
    if (!field?.value) return;
    const previous = { text: field.value, intent: draft.draftIntent, undone: false };
    field.focus({ preventScroll: true });
    field.select();
    if (document.execCommand("delete")) lastClear.current = previous;
  }

  useWindowCommands(clearBindings, {
    clearDraft: {
      when: () => {
        const field = input.current;
        if (!field || field.disabled || !field.value) return false;
        return isMac || (!window.getSelection()?.toString() &&
          (document.activeElement !== field || field.selectionStart === field.selectionEnd));
      },
      run: clear,
    },
    undoClear: {
      when: () => !!lastClear.current && !lastClear.current.undone && input.current?.value === "",
      run: () => {
        const previous = lastClear.current!;
        previous.undone = true;
        restore(previous.text, previous.intent);
        input.current?.focus({ preventScroll: true });
      },
    },
    redoClear: {
      when: () => !!lastClear.current?.undone && input.current?.value === lastClear.current.text,
      run: clear,
    },
  }, input);
}
