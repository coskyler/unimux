import { Paperclip } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Intake = { enabled: boolean; dropLabel?: string; accept: readonly string[]; receive(files: File[]): void; onReject?(): void };
const Context = createContext<((intake: Intake) => () => void) | null>(null);
const extensions: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf" };

function inputFile(file: File) {
  const mime = file.type || extensions[file.name.split(".").at(-1)?.toLowerCase() ?? ""];
  return mime && !file.type ? new File([file], file.name, { type: mime, lastModified: file.lastModified }) : file;
}

/** Window hosts own file event routing; individual windows opt in and declare supported types. */
export function WindowFileIntake({ children, visible, active }: { children: ReactNode; visible: boolean; active: boolean }) {
  const [dropping, setDropping] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const handler = useRef<Intake | undefined>(undefined);
  const register = useRef((intake: Intake) => {
    handler.current = intake;
    return () => { if (handler.current === intake) handler.current = undefined; };
  }).current;
  function receive(raw: File[]) {
    const intake = handler.current;
    if (!intake?.enabled || !raw.length) return false;
    const files = raw.map(inputFile);
    const supported = files.filter(file => intake.accept.includes(file.type));
    if (supported.length) intake.receive(supported);
    if (supported.length !== files.length) intake.onReject?.();
    return supported.length > 0;
  }
  useLayoutEffect(() => {
    if (!active || !visible) return;
    function paste(event: ClipboardEvent) {
      const target = event.target;
      if (!(target instanceof HTMLElement) || event.defaultPrevented || target.closest('[role="dialog"], [role="menu"], [data-file-intake="ignore"]')) return;
      const panel = root.current?.closest('[role="tabpanel"]');
      const selectedTab = target.matches('[role="tab"][aria-selected="true"]') && target.getAttribute("aria-controls") === panel?.id;
      if (!root.current?.contains(target) && target !== document.body && !selectedTab) return;
      if (receive(Array.from(event.clipboardData?.files ?? []))) event.preventDefault();
    }
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
  }, [active, visible]);
  useLayoutEffect(() => {
    const clear = () => setDropping(false);
    if (!visible) clear();
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    window.addEventListener("blur", clear);
    return () => { window.removeEventListener("dragend", clear); window.removeEventListener("drop", clear); window.removeEventListener("blur", clear); };
  }, [visible]);
  return <Context value={register}>
    <div ref={root} style={{ display: "contents" }} onDragOver={event => {
      if (!visible || !handler.current || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = handler.current.enabled ? "copy" : "none";
      setDropping(handler.current.enabled);
    }} onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !root.current?.contains(event.relatedTarget)) setDropping(false);
    }} onDrop={event => {
      if (!visible || !handler.current || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      setDropping(false);
      receive(Array.from(event.dataTransfer.files));
    }}>{children}{dropping && visible && <div className="window-file-drop" aria-hidden="true"><span><Paperclip size={15} aria-hidden="true"/>{handler.current?.dropLabel ?? "Drop files"}</span></div>}</div>
  </Context>;
}

export function useWindowFileIntake(intake: Intake) {
  const register = useContext(Context);
  const latest = useRef(intake);
  useLayoutEffect(() => { latest.current = intake; });
  useLayoutEffect(() => register?.({
    get enabled() { return latest.current.enabled; },
    get accept() { return latest.current.accept; },
    get dropLabel() { return latest.current.dropLabel; },
    receive(files) { latest.current.receive(files); },
    onReject() { latest.current.onReject?.(); },
  }), [register]);
}
