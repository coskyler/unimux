import { Expand } from "lucide-react";
import { IconButton } from "../../design/Button";
import { Tooltip } from "../../design/Tooltip";
import { preserveMediaTriggerFocus } from "./messageMedia";

export function ExpandVideo({ position, onExpand }: {
  position?: { top: number; right: number };
  onExpand(): void;
}) {
  return <Tooltip content="Expand video">
    <IconButton aria-label="Expand video" style={position && { top: position.top + 8, right: position.right + 8 }}
      onMouseDown={preserveMediaTriggerFocus}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        onExpand();
      }}><Expand size={16}/></IconButton>
  </Tooltip>;
}
