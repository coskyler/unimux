import type { SteeringDelivery } from "@unimux/daemon-protocol";

const labels = {
  pending: "Sending guidance…",
  accepted: "Guidance queued by provider",
  rejected: "Guidance was not delivered",
  uncertain: "Guidance delivery unconfirmed",
} as const;

export function SteeringStatus({delivery}: {delivery: SteeringDelivery}) {
  const {status, detail} = delivery;
  if (status === "applied") return null;
  const delivering = status === "pending" || status === "accepted";
  return <small className="agent-steering-status" role="status" title={detail}
    data-delivering={delivering || undefined} data-warning={!delivering || undefined}>
    {labels[status]}{detail && ` — ${detail}`}
  </small>;
}
