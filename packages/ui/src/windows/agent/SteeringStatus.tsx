import { CircleAlert, Clock3, LoaderCircle } from "lucide-react";
import type { SteeringDelivery } from "@unimux/daemon-protocol";
import { Tooltip } from "../../design/Tooltip";

const states = {
  pending: { label: "Sending guidance…", Icon: LoaderCircle },
  accepted: { label: "Guidance queued by provider", Icon: Clock3 },
  rejected: { label: "Guidance was not delivered", Icon: CircleAlert },
  uncertain: { label: "Guidance delivery unconfirmed", Icon: CircleAlert },
};

export function SteeringStatus({delivery}: {delivery: SteeringDelivery}) {
  const {status, detail} = delivery;
  if (status === "applied") return null;
  const { label, Icon } = states[status];
  const hint = detail ? `${label} — ${detail}` : label;
  const delivering = status === "pending" || status === "accepted";
  return <Tooltip content={hint}><span className="agent-steering-status" role="status" aria-label={hint}
    data-delivering={delivering || undefined} data-warning={!delivering || undefined}>
    <Icon size={13} className={delivering ? "agent-work-spinner" : undefined} aria-hidden="true"/>
  </span></Tooltip>;
}
