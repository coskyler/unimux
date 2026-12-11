import { autoUpdate, flip, hide, offset, shift, size, useDismiss, useFloating, useFocus, useHover, useInteractions, useMergeRefs } from "@floating-ui/react";
import { cloneElement, createContext, useContext, useEffect, useId, useState, type HTMLProps, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./tooltip.css";

const ActiveTooltip = createContext<ReturnType<typeof useState<string>> | null>(null);

export const TooltipBoundary = createContext<(() => HTMLElement) | undefined>(undefined);

export function TooltipProvider({ children }: { children: ReactNode }) {
  const active = useState<string>();
  return <ActiveTooltip value={active}>{children}</ActiveTooltip>;
}

type TooltipProps = {
  children: ReactElement<HTMLProps<HTMLElement>>;
  content?: ReactNode;
  delayMs?: number;
  placement?: "top" | "bottom";
};

export function Tooltip({ children, content, delayMs = 400, placement = "top" }: TooltipProps) {
  const [active, setActive] = useContext(ActiveTooltip)!;
  const getBoundary = useContext(TooltipBoundary);
  const id = useId();
  const enabled = content != null && content !== "";
  const open = enabled && active === id;
  const boundary = open ? getBoundary?.() : undefined;
  const limits = { boundary, padding: 6 };
  const { refs, floatingStyles, middlewareData, isPositioned, update, context } = useFloating<HTMLElement>({
    open,
    onOpenChange: show => setActive(current => show ? id : current === id ? undefined : current),
    placement, strategy: "fixed", whileElementsMounted: autoUpdate,
    middleware: [
      offset(4), flip(limits), shift({ ...limits, crossAxis: true }),
      size({ ...limits, apply({ availableWidth, availableHeight, elements }) {
        elements.floating.style.setProperty("--tooltip-width", `${Math.max(0, availableWidth)}px`);
        elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
      } }), hide(),
    ],
  });
  useEffect(() => {
    if (!boundary) return;
    const observer = new ResizeObserver(update);
    observer.observe(boundary);
    return () => observer.disconnect();
  }, [boundary, update]);
  const hover = useHover(context, { enabled, delay: { open: delayMs }, move: false });
  const focus = useFocus(context, { enabled });
  const dismiss = useDismiss(context, { enabled, referencePress: true, ancestorScroll: true, bubbles: true });
  const { getReferenceProps } = useInteractions([hover, focus, dismiss]);
  const ref = useMergeRefs([children.props.ref, refs.setReference]);
  const describedBy = [children.props["aria-describedby"], open && id].filter(Boolean).join(" ") || undefined;
  return <>
    {cloneElement(children, { ...getReferenceProps(children.props), ref, "aria-describedby": describedBy })}
    {open && createPortal(
      <div ref={refs.setFloating} role="tooltip" id={id} className="tooltip"
        style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }} hidden={middlewareData.hide?.referenceHidden}>
        {content}
      </div>, document.body,
    )}
  </>;
}
