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
      if (!status && !needsSignIn) return <UsageMeter key={entry.id} loginId={entry.id} name={entry.name} />;
      const icon = <ProviderIcon loginId={entry.id} size={14} />;
      return (
        <section className="provider-summary" key={entry.id} aria-label={entry.name}>
          {status ? <>{icon}{status}</> : (
            <Button
              variant="ghost"
              className="provider-trigger"
              aria-label={`Sign in to ${entry.name}`}
              onClick={() => accounts.signIn(entry.id)}
            >
              {icon}Sign in
            </Button>
          )}
        </section>
      );
    });
}

function useUsage(loginId: string) {
  const client = useAgentClient();
  const [report, setReport] = useState<UsageReport>();
  useEffect(() => {
    let stop: (() => void) | undefined;
    function syncVisibility() {
      if (document.hidden) {
        stop?.();
        stop = undefined;
      } else stop ??= client.watchUsage(loginId, setReport);
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop?.();
    };
  }, [client, loginId]);
  return report;
}

const outcomes: Record<ResetOutcome, string> = {
  reset: "Reset applied.",
  nothingToReset: "No eligible limits need a reset.",
  noCredit: "This reset is no longer available.",
  alreadyRedeemed: "This reset was already used.",
};

function UsageMeter({ loginId, name }: { loginId: string; name: string }) {
  const report = useUsage(loginId);
  // The title bar fits two meters. The panel shows every window in provider order.
  const windows = report?.windows.filter((row) => !row.bucket).slice(0, 2);
  const details = <UsagePanel loginId={loginId} name={name} report={report} />;
  return (
    <section className="provider-summary" aria-label={name}>
      <Tooltip interactive content={details} delayMs={0} placement="bottom">
        <Button variant="ghost" className="provider-trigger" aria-label={name + " usage"}>
          <ProviderIcon loginId={loginId} size={14} />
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

const RESET_CONFIRM_DELAY_MS = 1000;
type ResetConfirmation = { id: string; ready: boolean };

function UsagePanel({ loginId, name, report }: { loginId: string; name: string; report?: UsageReport }) {
  const client = useAgentClient();
  const accounts = useContext(AccountsContext);
  const login = accounts?.entries.find(entry => entry.id === loginId);
  const title = login?.account ? login.customName ?? login.providerName : name;
  const email = login?.account === title ? undefined : login?.account;
  const panel = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState<ResetConfirmation>();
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
  useEffect(() => {
    if (!confirm || confirm.ready) return;
    const timer = setTimeout(() => {
      setConfirm(current => current === confirm ? { ...confirm, ready: true } : current);
    }, RESET_CONFIRM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [confirm]);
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
      if (offer) setStatus(outcomes[await client.request("login.usage.reset", { loginId, offer: offer.id })]);
      else await client.request("login.usage.refresh", { loginId });
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not update usage.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div ref={panel} className="usage-panel" tabIndex={-1}>
      <div className="usage-header">
        <ProviderIcon loginId={loginId} size={email ? 26 : 14} />
        <div className="usage-identity">
          <strong>{title}</strong>
          {email && <span>{email}</span>}
        </div>
        <Button size="compact" variant="ghost" aria-label="Refresh usage" disabled={pending || coolingDown}
          onClick={() => void update()}>
          <RefreshCw size={12} aria-hidden="true" />
          {pending ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      <QuotaDetails name={name} report={report} now={now} />
      {report?.issue === "auth" && accounts && login?.canSignIn && (
        <Button size="compact" onClick={() => {
          focusPanel();
          accounts.signIn(loginId);
        }}>
          Sign in
        </Button>
      )}
      <section className="usage-resets" aria-label="Usage Resets">
        <strong className="usage-section-title">Usage Resets</strong>
        {!report?.resets?.length && (
          <p>{!report || pending ? "Checking availability…" : report.resets ? "No usage resets available." : "Reset availability unknown."}</p>
        )}
        {report?.resets?.map(offer => (
          <ResetRow key={offer.id} offer={offer} now={now} pending={!!pending}
            confirmation={confirm?.id === offer.id ? confirm : undefined}
            onSelect={pointer => {
              if (pointer) focusPanel();
              setConfirm({ id: offer.id, ready: false });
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

function resetExpiry(offer: UsageReset, now: number) {
  if (offer.expiresAt === null) return "No expiration";
  if (!offer.expiresAt) return "Expiration not provided";
  const date = new Date(offer.expiresAt);
  const minutes = Math.ceil((date.getTime() - now) / 60_000);
  if (minutes <= 0) return "Expired";
  if (offer.earliestOnly) return "Earliest known expiry · " + timeLabel(date, now);
  return "Expires in " + remaining(minutes) + " · " + timeLabel(date, now);
}

function ResetRow({ offer, now, pending, confirmation, onSelect, onUse }: {
  offer: UsageReset;
  now: number;
  pending: boolean;
  confirmation?: ResetConfirmation;
  onSelect(pointer: boolean): void;
  onUse(): void;
}) {
  const waiting = confirmation && !confirmation.ready;
  const { label, description, blockedReason, availableAt } = offer;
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
        {blockedReason !== undefined && (
          <p>{blockedReason}{availableAt && <> · <time dateTime={availableAt}>{timeLabel(new Date(availableAt), now)}</time></>}</p>
        )}
      </div>
      {blockedReason === undefined && !expired && (
        <Button size="compact" className="usage-reset-button" variant={confirmation ? "primary" : "secondary"}
          disabled={pending} aria-disabled={waiting || undefined}
          style={{ animationDuration: RESET_CONFIRM_DELAY_MS + "ms" }}
          onKeyDown={event => {
            if (event.repeat && event.key === "Enter") event.preventDefault();
          }}
          onClick={event => {
            if (!confirmation) onSelect(event.detail > 0);
            else if (confirmation.ready) onUse();
          }}>
          <span aria-hidden={!!confirmation}>Use reset</span>
          <span aria-hidden={!confirmation}>Confirm</span>
        </Button>
      )}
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
          {id && <strong className="usage-section-title">{rows[0]!.bucket?.name}</strong>}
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
