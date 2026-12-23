import {
  FloatingFocusManager, FloatingPortal, type HandleClose, hide, safePolygon, useDismiss, useFloating,
  useFocus, useHover, useInteractions, useMergeRefs,
} from "@floating-ui/react";
import { cloneElement, createContext, useContext, useEffect, useId, useState, type HTMLProps, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOverlayLayout } from "./overlay";
import { TouchControls } from "./touch";
import { useTouchTooltip } from "./useTouchTooltip";
import "./tooltip.css";

const ActiveTooltip = createContext<ReturnType<typeof useState<string>> | null>(null);

export function TooltipProvider({ children }: { children: ReactNode }) {
  const touch = useContext(TouchControls);
  const active = useState<string>();
  const [, setActive] = active;
  useEffect(() => {
    if (!touch) return;
    const dismiss = () => setActive(undefined);
    document.addEventListener("visibilitychange", dismiss);
    return () => document.removeEventListener("visibilitychange", dismiss);
  }, [touch]);
  return <ActiveTooltip value={active}>{children}</ActiveTooltip>;
}

type TooltipProps = {
  children: ReactElement<HTMLProps<HTMLElement>>;
  content?: ReactNode;
  touchContent?: ReactNode;
  tapToToggle?: boolean;
  delayMs?: number;
  placement?: "top" | "bottom";
  interactive?: boolean;
};

const interactiveClose: HandleClose = context => {
  const check = safePolygon({ requireIntent: false })(context);
  return event => {
    // Replacing controls can shrink the panel under a stationary pointer.
    // Let the next mousemove decide whether the pointer has left.
    const panel = context.elements.floating;
    if (event.type === "mouseleave" && event.target === panel && panel?.contains(document.activeElement)) return;
    check(event);
  };
};

export function Tooltip({ children, content, touchContent, tapToToggle = false, delayMs = 400, placement = "top", interactive = false }: TooltipProps) {
  const [active, setActive] = useContext(ActiveTooltip)!;
  const touch = useContext(TouchControls);
  const id = useId();
  const label = touch ? touchContent ?? content : content;
  const enabled = label != null && label !== "";
  const open = enabled && active === id;
  const change = (show: boolean) => setActive(current => show ? id : current === id ? undefined : current);
  const gesture = useTouchTooltip(enabled ? touch : undefined, tapToToggle, open, change);
  const layout = useOverlayLayout(open, 4);
  const { refs, floatingStyles, middlewareData, isPositioned, context } = useFloating<HTMLElement>({
    open,
    onOpenChange: change,
    placement, ...layout, middleware: [...layout.middleware, hide()],
  });
  const hover = useHover(context, {
    enabled, delay: { open: delayMs }, move: false, mouseOnly: !!touch,
    handleClose: interactive ? interactiveClose : undefined,
  });
  const focus = useFocus(context, { enabled });
  const dismiss = useDismiss(context, {
    enabled, referencePress: !(touch && tapToToggle) && (!interactive || !!children.props.onClick), ancestorScroll: true,
    // Escape dismisses interactive controls before the active pane handles shortcuts.
    capture: { escapeKey: interactive }, bubbles: { escapeKey: !interactive, outsidePress: true },
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss, gesture]);
  const ref = useMergeRefs([children.props.ref, refs.setReference]);
  const describedBy = [children.props["aria-describedby"], open && !interactive && id].filter(Boolean).join(" ") || undefined;
  const panel = open && (
    <div {...(interactive && getFloatingProps())} ref={refs.setFloating} id={id}
      role={interactive ? "group" : "tooltip"} aria-label={interactive ? children.props["aria-label"] : undefined}
      className={interactive ? "tooltip tooltip-interactive scroll-y scroll-isolated" : "tooltip"}
      style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }} hidden={middlewareData.hide?.referenceHidden}>
      {label}
    </div>
  );
  const triggerProps = {
    ...getReferenceProps(children.props),
    ref,
    "aria-describedby": describedBy,
    "data-touch-tooltip": gesture ? "" : undefined,
    "aria-controls": interactive && open ? id : children.props["aria-controls"],
    "data-tooltip-open": (interactive && open && !middlewareData.hide?.referenceHidden) || undefined,
  };
  return <>
    {cloneElement(children, triggerProps)}
    {panel && (interactive ? (
      <FloatingPortal>
        <FloatingFocusManager context={context} modal={false} initialFocus={-1}>
          {panel}
        </FloatingFocusManager>
      </FloatingPortal>
    ) : createPortal(panel, refs.domReference.current?.closest("dialog") ?? document.body))}
  </>;
}
