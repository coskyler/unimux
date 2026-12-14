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
  noCredit: "No credit available.",
  alreadyRedeemed: "This credit was already used.",
};

function UsageMeter({ provider, name }: { provider: string; name: string }) {
  const report = useUsage(provider);
  const windows = report?.windows.filter((row) => !row.bucket);
  const details = <UsagePanel provider={provider} name={name} report={report} />;
  return (
    <section className="provider-summary" aria-label={name}>
      <Tooltip interactive content={details} delayMs={0} placement="bottom">
        <Button variant="ghost" className="provider-trigger" aria-label={name + " usage"}>
          <ProviderIcon provider={provider} size={14} />
          {windows?.length ? (
            <span className="provider-meters">
              {windows.map((row) => (
                <span className="provider-quota" key={row.label}>
                  <progress
                    className="usage-progress"
                    data-warning={row.used >= 80 || undefined}
                    aria-label={name + " " + row.label + " usage"}
                    max={100}
                    value={row.used}
                  />
                  <span>{Math.round(row.used)}%</span>
                  <span>{row.label === "Weekly" ? "wk" : "sess"}</span>
                </span>
              ))}
            </span>
          ) : !report ? (
            "Loading…"
          ) : report.windows.length ? (
            "Model limits"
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
  const [confirm, setConfirm] = useState<UsageReset>();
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
      {!!report?.resets?.length && (
        <section className="usage-credits" aria-label="Reset credits">
          <strong>Reset credits</strong>
          {report.resets.map(offer => {
            const confirming = confirm?.id === offer.id;
            return (
              <div key={offer.id} className="usage-offer">
                <div className="usage-heading">
                  <strong>{offer.label}</strong>
                  <span>{offer.count} left</span>
                  {!confirming && (
                    <Button size="compact" disabled={pending} aria-label={"Use " + offer.label}
                      onClick={() => {
                        focusPanel();
                        setConfirm(offer);
                      }}>
                      Use credit
                    </Button>
                  )}
                </div>
                <p>{offer.description}</p>
                {offer.expiresAt && (
                  <div className="usage-expiry">
                    <Clock3 size={12} aria-hidden="true" />
                    <time dateTime={offer.expiresAt}>{creditExpiry(offer.expiresAt, offer.count, now)}</time>
                  </div>
                )}
                {confirming && (
                  <>
                    <p>This uses one credit and can’t be undone.</p>
                    <div className="usage-actions">
                      <Button size="compact" onClick={() => {
                        focusPanel();
                        setConfirm(undefined);
                      }}>Cancel</Button>
                      <Button size="compact" variant="primary" disabled={pending} onClick={() => void update(offer)}>
                        Confirm reset
                      </Button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </section>
      )}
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
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function creditExpiry(value: string, count: number, now: number) {
  const date = new Date(value);
  const minutes = Math.ceil((date.getTime() - now) / 60_000);
  const label = count > 1 ? "Next credit expires in " : "Credit expires in ";
  return minutes > 0 ? label + remaining(minutes) + " · " + timeLabel(date, now) : "Credit expired";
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
            <div className="provider-limit" key={row.label}>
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
