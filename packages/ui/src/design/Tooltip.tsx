import { hide, useDismiss, useFloating, useFocus, useHover, useInteractions, useMergeRefs } from "@floating-ui/react";
import { cloneElement, createContext, useContext, useId, useState, type HTMLProps, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOverlayLayout } from "./overlay";
import "./tooltip.css";

const ActiveTooltip = createContext<ReturnType<typeof useState<string>> | null>(null);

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
  const id = useId();
  const enabled = content != null && content !== "";
  const open = enabled && active === id;
  const layout = useOverlayLayout(open, 4);
  const { refs, floatingStyles, middlewareData, isPositioned, context } = useFloating<HTMLElement>({
    open,
    onOpenChange: show => setActive(current => show ? id : current === id ? undefined : current),
    placement, ...layout, middleware: [...layout.middleware, hide()],
  });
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
