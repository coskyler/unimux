import { CircleAlert, Clock3, LoaderCircle, type LucideIcon } from "lucide-react";
import type { SteeringDelivery } from "@unimux/daemon-protocol";
import { Tooltip } from "../../design/Tooltip";
import { IconButton } from "../../design/Button";

export function MessageStatus({ label, icon: Icon, pending, warning, retry }: {
  label: string; icon: LucideIcon; pending?: boolean; warning?: boolean; retry?: () => void;
}) {
  const icon = <Icon size={13} className={pending ? "agent-work-spinner" : undefined} aria-hidden="true"/>;
  return <Tooltip content={label} tapToToggle={!retry}>{retry
    ? <IconButton aria-label={label} onClick={retry} className="agent-message-status">{icon}</IconButton>
    : <span className="agent-message-status" role="status" aria-label={label}
        data-delivering={pending || undefined} data-warning={warning || undefined}>{icon}</span>}
  </Tooltip>;
}

const states = {
  pending: { label: "Sending guidance…", icon: LoaderCircle },
  accepted: { label: "Guidance queued by provider", icon: Clock3 },
  rejected: { label: "Guidance was not delivered", icon: CircleAlert },
  uncertain: { label: "Guidance delivery unconfirmed", icon: CircleAlert },
};

export function SteeringStatus({delivery}: {delivery: SteeringDelivery}) {
  if (delivery.status === "applied") return null;
  const { label, icon } = states[delivery.status];
  const pending = delivery.status === "pending" || delivery.status === "accepted";
  return <MessageStatus icon={icon} label={delivery.detail ? `${label} — ${delivery.detail}` : label}
    pending={pending} warning={!pending}/>;
}
