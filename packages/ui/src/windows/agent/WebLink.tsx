import { File, Globe } from "lucide-react";
import { useCallback, useState, type MouseEvent, type ReactNode } from "react";
import { webLinkUrl, type WebCitation } from "@unimux/daemon-protocol";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { Button } from "../../design/Button";
import { PopupMenu, type PopupAnchor } from "../../design/PopupMenu";

// A fixed-origin, domain-only lookup. Do not contact arbitrary destinations or
// prefetch icons just because a model mentioned a URL.
const iconStates = new Map<string, "requested" | "missing">();
function faviconUrl(host: string): string | undefined {
  if (!/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}$/i.test(host) ||
      /\.(?:local|localhost|test|invalid|example|internal|intranet|lan|home|onion|corp)$/i.test(host)) return;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;
}

function rememberIcon(host: string, state: "requested" | "missing") {
  if (iconStates.size >= 256 && !iconStates.has(host)) iconStates.delete(iconStates.keys().next().value!);
  iconStates.set(host, state);
}

type LinkTarget = { href: string; source?: string; resolveHref?: never } | { href?: never; source: string; resolveHref: () => Promise<string> };

/** One presentation and action owner for both links and positively identified web citations. */
export function WebLink({ href, children, source, resolveHref, kind = "link" }: LinkTarget & { children: ReactNode; kind?: "link" | "citation" }) {
  const client = useAgentClient();
  const url = href ? webLinkUrl(href) : undefined;
  const host = url?.hostname ?? "";
  const [requestedHost, setRequestedHost] = useState<string>();
  const [failedHost, setFailedHost] = useState<string>();
  const [menu, setMenu] = useState<PopupAnchor>();
  const [error, setError] = useState<string>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const linkHref = resolveHref ? source : url?.href;
  if (!linkHref) return <span title={href}>{children}</span>;

  function requestIcon() {
    if (iconStates.get(host) === "missing" || !faviconUrl(host)) return;
    rememberIcon(host, "requested");
    setRequestedHost(host);
  }
  const icon = (requestedHost === host || iconStates.get(host) === "requested") &&
    failedHost !== host && iconStates.get(host) !== "missing" ? faviconUrl(host) : undefined;

  async function open() {
    setError(undefined);
    try { await client.openExternalLink(resolveHref ? await resolveHref() : url!.href); } catch (failure) { setError(errorText(failure)); }
  }
  async function copy() {
    setError(undefined);
    try { await navigator.clipboard.writeText(source ?? url!.href); } catch (failure) { setError(errorText(failure)); }
  }
  function activate(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    void open();
  }

  return <>
    <a className={kind === "citation" ? "agent-link agent-citation" : "agent-link"}
      href={linkHref} title={source ?? linkHref} rel="noopener noreferrer"
      onClick={activate} onAuxClick={event => { if (event.button === 1) activate(event); }}
      onPointerEnter={requestIcon} onFocus={requestIcon}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({ element: event.currentTarget, x: event.clientX, y: event.clientY });
      }}
      onKeyDown={event => {
        if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({ element: event.currentTarget, x: rect.left, y: rect.bottom });
      }}>
      {source ? <File className="agent-link-icon" size={12} aria-hidden="true" /> : icon ? <img className="agent-link-icon" src={icon} alt="" referrerPolicy="no-referrer" draggable={false}
        onError={() => { rememberIcon(host, "missing"); setFailedHost(host); }} />
        : <Globe className="agent-link-icon" size={12} aria-hidden="true" />}
      <span className="agent-link-label">{children}</span>
    </a>
    {error && <span className="agent-error agent-link-error" role="alert">{error}</span>}
    {menu && <PopupMenu anchor={menu} onClose={closeMenu} actions={[
      { label: "Open in browser", run: () => void open() },
      { label: "Copy link", run: () => void copy() },
    ]} />}
  </>;
}

const VISIBLE_CITATIONS = 2;
export function CitationGroup({ citations }: { citations: readonly WebCitation[] }) {
  const [expanded, setExpanded] = useState(false);
  const more = Math.max(0, citations.length - VISIBLE_CITATIONS);
  if (!citations.length) return null;
  return <div className="agent-citations" role="group" aria-label="Citations">
    <span className="agent-muted">Sources</span>
    {(expanded ? citations : citations.slice(0, VISIBLE_CITATIONS)).map(source =>
      <WebLink key={source.url} href={source.url} kind="citation">
        {source.title || webLinkUrl(source.url)?.hostname || source.url}
      </WebLink>)}
    {more > 0 && <Button className="agent-citation-more" variant="ghost"
      aria-expanded={expanded} aria-label={expanded ? "Show fewer citations" : `Show ${more} more citations`}
      onClick={() => setExpanded(value => !value)}>{expanded ? "Show less" : `+${more}`}</Button>}
  </div>;
}
