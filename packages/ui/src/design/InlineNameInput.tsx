import { useLayoutEffect, useRef, useState } from "react";
import { Input } from "./Input";

export function InlineNameInput({ label, name, maxLength, canFocus = true, onFinish }: {
  label: string;
  name: string;
  maxLength?: number;
  canFocus?: boolean;
  onFinish(name: string | undefined, returnFocus: boolean): void;
}) {
  const [initial] = useState(name);
  const [draft, setDraft] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);

  useLayoutEffect(() => {
    if (!canFocus || !input.current) return;
    input.current.focus({ preventScroll: true });
    // Keep the caret at the start so WebKit doesn't scroll to the end on selection.
    input.current.setSelectionRange(0, input.current.value.length, "backward");
  }, [canFocus]);

  function finish(save: boolean, returnFocus: boolean) {
    if (finished.current) return;
    finished.current = true;
    const next = draft.trim();
    onFinish(save && next !== initial && next !== name ? next : undefined, returnFocus);
  }

  return (
    <span className="inline-name-field">
      <span aria-hidden="true">{draft}</span>
      <Input
        ref={input}
        variant="inline"
        aria-label={label}
        value={draft}
        maxLength={maxLength}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => finish(true, false)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === "Enter", true);
        }}
      />
    </span>
  );
}
