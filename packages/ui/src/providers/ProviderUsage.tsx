import { Clock3, RefreshCw } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import type { ResetOutcome, UsageReport, UsageReset, QuotaWindow } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { Button } from "../design/Button";
import { Tooltip } from "../design/Tooltip";
import { AccountsContext } from "./Providers";
import { ProviderIcon } from "./icons";

export function ProviderUsage() {
  const accounts = useContext(AccountsContext);
  if (!accounts) return null;
  return accounts.entries
    .filter((entry) => accounts.selected.includes(entry.id))
    .map((entry) => {
      const status = !accounts.ready ? "Offline" : !entry.available ? "Unavailable" : undefined;
      const needsSignIn = ["signed_out", "signing_in", "failed"].includes(entry.auth?.status ?? "");
      if (!status && !needsSignIn) return <UsageMeter key={entry.id} provider={entry.id} name={entry.name} />;
      return (
        <section className="provider-summary" key={entry.id} aria-label={entry.name}>
          <ProviderIcon provider={entry.id} size={14} />
          {status ?? (
            <Button
              variant="ghost"
              className="provider-sign-in"
              aria-label={`Sign in to ${entry.name}`}
              onClick={() => accounts.signIn(entry.id)}
            >
              Sign in
            </Button>
          )}
        </section>
      );
    });
}

function useUsage(provider: string) {
  const client = useAgentClient();
  const [report, setReport] = useState<UsageReport>();
  useEffect(() => {
    let stop: (() => void) | undefined;
    function syncVisibility() {
      if (document.hidden) {
        stop?.();
        stop = undefined;
      } else stop ??= client.watchUsage(provider, setReport);
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop?.();
    };
  }, [client, provider]);
  return report;
}

export function ModelUsage({ provider, name }: { provider: string; name: string }) {
  return <UsagePanel provider={provider} name={name} report={useUsage(provider)} />;
}

const outcomes: Record<ResetOutcome, string> = {
  reset: "Reset applied.",
  nothingToReset: "No eligible limits need a reset.",
  noCredit: "This reset is no longer available.",
  alreadyRedeemed: "This reset was already used.",
};

function UsageMeter({ provider, name }: { provider: string; name: string }) {
  const report = useUsage(provider);
  // The title bar fits two meters. The panel shows every window in provider order.
  const windows = report?.windows.filter((row) => !row.bucket).slice(0, 2);
  const details = <UsagePanel provider={provider} name={name} report={report} />;
  return (
    <section className="provider-summary" aria-label={name}>
      <Tooltip interactive content={details} delayMs={0} placement="bottom">
        <Button variant="ghost" className="provider-trigger" aria-label={name + " usage"}>
          <ProviderIcon provider={provider} size={14} />
          {windows?.length ? (
            <span className="provider-meters">
              {windows.map((row) => (
                <span className="provider-quota" key={row.id}>
                  <progress
                    className="usage-progress"
                    data-warning={row.used >= 80 || undefined}
                    aria-label={name + " " + row.label + " usage"}
                    max={100}
                    value={row.used}
                  />
                  <span>{Math.round(row.used)}%</span>
                  <span>{row.shortLabel}</span>
                </span>
              ))}
            </span>
          ) : !report ? (
            "Loading…"
          ) : report.windows.length ? (
            "Usage limits"
          ) : (
            "Usage unavailable"
          )}
        </Button>
      </Tooltip>
    </section>
  );
}

function UsagePanel({ provider, name, report }: { provider: string; name: string; report?: UsageReport }) {
  const client = useAgentClient();
  const accounts = useContext(AccountsContext);
  const panel = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!report?.retryAt || report.retryAt <= Date.now()) return;
    const timer = setTimeout(() => setNow(Date.now()), report.retryAt - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [report?.retryAt]);
  const pending = busy || report?.refreshing;
  const coolingDown = !!report?.retryAt && report.retryAt > Date.now();
  function focusPanel() {
    panel.current?.focus({ preventScroll: true });
  }
  async function update(offer?: UsageReset) {
    focusPanel();
    setBusy(true);
    setStatus("");
    setConfirm(undefined);
    try {
      if (offer) setStatus(outcomes[await client.request("provider.usage.reset", { provider, offer: offer.id })]);
      else await client.request("provider.usage.refresh", { provider });
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not update usage.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div ref={panel} className="usage-panel" tabIndex={-1}>
      <div className="usage-heading">
        <ProviderIcon provider={provider} size={14} />
        <strong>{name}</strong>
        <Button size="compact" variant="ghost" aria-label="Refresh usage" disabled={pending || coolingDown}
          onClick={() => void update()}>
          <RefreshCw size={12} aria-hidden="true" />
          {pending ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      <QuotaDetails name={name} report={report} now={now} />
      {report?.issue === "auth" && accounts?.entries.find((p) => p.id === provider)?.canSignIn && (
        <Button size="compact" onClick={() => {
          focusPanel();
          accounts.signIn(provider);
        }}>
          Sign in
        </Button>
      )}
      <section className="usage-resets" aria-label="Usage Resets">
        <strong>Usage Resets</strong>
        {!report?.resets?.length && (
          <p>{!report || pending ? "Checking availability…" : report.resets ? "No usage resets available." : "Reset availability unknown."}</p>
        )}
        {report?.resets?.map(offer => (
          <ResetRow key={offer.id} offer={offer} now={now} pending={!!pending}
            confirming={confirm === offer.id}
            onConfirm={show => {
              focusPanel();
              setConfirm(show ? offer.id : undefined);
            }}
            onUse={() => void update(offer)} />
        ))}
      </section>
      {status && <p role="status">{status}</p>}
    </div>
  );
}

function timeLabel(date: Date, now: number) {
  return date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    ...(date.getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }),
  });
}

function remaining(minutes: number) {
  if (minutes < 60) return minutes + "m";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

function resetDetails(scope: UsageReset["scope"]): [string, string] {
  switch (scope) {
    case "account": return ["Account reset", "Refills your account limits."];
    case "full": return ["Full reset", "Refills your session and weekly limits."];
    case "session": return ["Session reset", "Refills only your session limit."];
    case "weekly": return ["Weekly reset", "Refills only your weekly limit."];
    default: {
      const { model, session, restoresWeekly } = scope;
      const refill = session ? `Refills your session and ${model} limits.` : `Refills your ${model} limit.`;
      const effect = restoresWeekly ? `${refill} Restores ${model}’s share of your weekly limit.`
        : session ? refill : `Refills only your ${model} weekly limit.`;
      return [model + " reset", effect];
    }
  }
}

function resetExpiry(offer: UsageReset, now: number) {
  if (offer.expiresAt === null) return "No expiration";
  if (!offer.expiresAt) return "Expiration not provided";
  const date = new Date(offer.expiresAt);
  const minutes = Math.ceil((date.getTime() - now) / 60_000);
  if (minutes <= 0) return "Expired";
  if (offer.earliestOnly) return "Earliest known expiry · " + timeLabel(date, now);
  return "Expires in " + remaining(minutes) + " · " + timeLabel(date, now);
}

function blockedReason(offer: UsageReset, now: number) {
  switch (offer.blocked) {
    case "paused": return "Paused by provider";
    case "limit": return "Available when you reach the limit";
    case "account": return "Couldn’t verify this account";
    case "waiting": return offer.availableAt ? "Available " + timeLabel(new Date(offer.availableAt), now) : "Temporarily unavailable";
    case "unavailable": return "Currently unavailable";
  }
}

function ResetRow({ offer, now, pending, confirming, onConfirm, onUse }: {
  offer: UsageReset;
  now: number;
  pending: boolean;
  confirming: boolean;
  onConfirm(show: boolean): void;
  onUse(): void;
}) {
  const [label, description] = resetDetails(offer.scope);
  const expired = !!offer.expiresAt && Date.parse(offer.expiresAt) <= now;
  const expiry = resetExpiry(offer, now);
  return (
    <div className="usage-offer" role="group" aria-label={label}>
      <div className="usage-offer-details">
        <div className="usage-heading">
          <strong>{label}</strong>
          <span>{offer.count} left</span>
        </div>
        <p>{description}</p>
        <div className="usage-expiry">
          <Clock3 size={12} aria-hidden="true" />
          {offer.expiresAt ? <time dateTime={offer.expiresAt}>{expiry}</time> : expiry}
        </div>
        {offer.blocked && <p>{blockedReason(offer, now)}</p>}
      </div>
      {!offer.blocked && !expired && (confirming ? (
        <div className="usage-confirm">
          <p>This uses one reset and can’t be undone.</p>
          <div className="usage-actions">
            <Button size="compact" onClick={() => onConfirm(false)}>Cancel</Button>
            <Button size="compact" variant="primary" disabled={pending} onClick={onUse}>Confirm reset</Button>
          </div>
        </div>
      ) : (
        <Button size="compact" disabled={pending} onClick={() => onConfirm(true)}>Use reset</Button>
      ))}
    </div>
  );
}

function resetTime(value: string, now: number) {
  const date = new Date(value);
  const minutes = Math.ceil((date.getTime() - now) / 60_000);
  if (minutes <= 0) return "Resets at " + timeLabel(date, now) + " · refresh due";
  return "Resets in " + remaining(minutes) + " · " + timeLabel(date, now);
}

function QuotaDetails({ name, report, now }: { name: string; report?: UsageReport; now: number }) {
  if (!report) return <>Loading…</>;
  const { windows, issue, retryAt } = report;
  const groups = new Map<string | undefined, QuotaWindow[]>();
  for (const row of windows) {
    const id = row.bucket?.id;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return (
    <div className="provider-limits">
      {[...groups].map(([id, rows]) => (
        <section key={id ?? ""}>
          {id && <strong>{rows[0]!.bucket?.name}</strong>}
          {rows.map((row) => (
            <div className="provider-limit" key={row.id}>
              <span>{row.label}</span>
              <span>{Math.round(row.used)}%</span>
              {row.resetsAt && <small className="scroll-x">{resetTime(row.resetsAt, now)}</small>}
              <progress
                className="usage-progress"
                max={100}
                value={row.used}
                aria-label={(row.bucket?.name ?? name) + " " + row.label + " used"}
              />
            </div>
          ))}
        </section>
      ))}
      {(issue || !windows.length) && (
        <p>
          {windows.length ? "Last known usage. " : ""}
          {issue === "auth"
            ? "Usage authorization expired."
            : issue === "rateLimited"
              ? retryAt && retryAt > now
                ? "Retry after " + new Date(retryAt).toLocaleTimeString()
                : "Rate limited. Try refreshing."
              : issue === "unsupported"
                ? "Usage unavailable for this configuration."
                : "Usage unavailable."}
        </p>
      )}
    </div>
  );
}
