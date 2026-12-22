import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ExpandVideo } from "./ExpandVideo";
import type { MediaItem } from "../../media/MediaViewer";
import { embeddedMedia, useOpenMessageMedia } from "./messageMedia";
import { EmbeddedContentPress } from "../api";
import { webLinkUrl } from "@unimux/daemon-protocol";
import { errorText } from "../../agentClient/client";
import { useAgentClient } from "../../agentClient/context";
import { subscribeTheme } from "../../design/theme";
import { ItemLayoutSizesContext } from "./transcriptLayout";
import { WidgetTextInput } from "./composerInput";
import { widgetMarkup, type WidgetSegment } from "./markdownHtml";

export function HtmlWidget({ widget, sessionId, online }: { widget: WidgetSegment; sessionId: string; online: boolean }) {
  const client = useAgentClient();
  const container = useRef<HTMLSpanElement>(null);
  const sizes = useContext(ItemLayoutSizesContext)?.widgets;
  const sizeKey = widget.start;
  useLayoutEffect(() => {
    const node = container.current, cached = sizes?.get(sizeKey);
    if (!node) return;
    if (cached && Math.abs(cached.width - node.clientWidth) < 1) {
      node.style.height = cached.height + "px";
      delete node.dataset.layoutPending;
    } else if (online && !node.querySelector("iframe[data-painted]")) node.dataset.layoutPending = "";
    else delete node.dataset.layoutPending;
  }, [sizes, sizeKey, online]);

  function setHeight(height: number) {
    const node = container.current;
    if (!node?.clientWidth) return;
    delete node.dataset.layoutPending;
    node.style.height = height + "px";
    sizes?.set(sizeKey, { width: node.clientWidth, height });
  }

  const [url, setUrl] = useState<string>();
  const [preview, setPreview] = useState<{ url: string; widget: WidgetSegment }>();
  const [failed, setFailed] = useState(false);
  const [linkError, setLinkError] = useState<string>();
  async function openLink(href: string) {
    const link = webLinkUrl(href);
    if (!link) return;
    setLinkError(undefined);
    try { await client.openExternalLink(link.href); } catch (failure) { setLinkError(errorText(failure)); }
  }
  useEffect(() => {
    if (!online) return;
    let current = true;
    setFailed(false);
    void client.request("html.preview.url", {}).then(
      result => { if (current) setUrl(result.url); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [client, online]);
  // Streaming revisions of this document reuse the same signed image and stylesheet URLs.
  const resolveFile = useMemo(() => {
    const files = new Map<string, Promise<string>>();
    return (source: string) => {
      let result = files.get(source);
      if (!result) {
        result = client.request("session.file.url", { sessionId, source }).then(file => file.url);
        files.set(source, result);
        void result.catch(() => files.delete(source));
      }
      return result;
    };
  }, [client, sessionId, url]);
  if (failed) return <span role="status">HTML preview unavailable</span>;
  // Activation always uses a new sandbox. Keep the inert document underneath
  // until its replacement reports layout, without giving it the final script.
  const retained = preview && preview.url === url && preview.widget.start === widget.start &&
    widget.source.startsWith(preview.widget.source) ? preview.widget : undefined;
  const inert = widget.complete ? retained : widget;
  return <>
    <span className="agent-html-widget" ref={container}>
      {url && inert && <WidgetDocument key={url + ":preview"} url={url} widget={inert} retiring={widget.complete}
        resolveFile={resolveFile} onOpenLink={openLink} onError={setFailed} onHeight={height => {
          setHeight(height);
          setPreview({ url, widget: inert });
        }}/>}
      {url && widget.complete && <WidgetDocument key={url + ":complete"} url={url} widget={widget}
        resolveFile={resolveFile} onOpenLink={openLink} onError={setFailed} onHeight={height => {
          setHeight(height);
          setPreview(undefined);
        }}/>}
    </span>
    {linkError && <span className="agent-error agent-link-error" role="alert">{linkError}</span>}
  </>;
}

function widgetTheme(frame: HTMLIFrameElement) {
  const style = getComputedStyle(frame);
  return { color: style.color, font: style.font || style.fontSize + " " + style.fontFamily, scheme: style.colorScheme };
}

type VideoPosition = { index: number; top: number; right: number };
function isVideoPosition(value: unknown): value is VideoPosition {
  return !!value && typeof value === "object" && "index" in value && Number.isInteger(value.index) &&
    "top" in value && Number.isFinite(value.top) && "right" in value && Number.isFinite(value.right);
}

function widgetMedia(value: unknown, authorized: Set<string>): MediaItem | undefined {
  if (!value || typeof value !== "object" || !("kind" in value) || !("source" in value) || !("label" in value)) return;
  const { kind, source, label } = value;
  if ((kind !== "video" && kind !== "image") || typeof label !== "string") return;
  if (typeof source === "string") {
    if (!source.startsWith("data:" + kind + "/") && !authorized.has(source.split("#", 1)[0]!) &&
        webLinkUrl(source)?.protocol !== "https:") return;
  } else if (!(source instanceof Blob) || (source.type && !source.type.startsWith(kind + "/"))) return;
  const time = "time" in value && typeof value.time === "number" && Number.isFinite(value.time) ? value.time : undefined;
  return { kind, source, label, time };
}

function WidgetDocument({ url, widget, retiring, resolveFile, onHeight, onOpenLink, onError }: {
  url: string; widget: WidgetSegment; retiring?: boolean; resolveFile: (source: string) => Promise<string>; onHeight(height: number): void; onError(failed: boolean): void;
  onOpenLink(href: string): void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [documentKey, setDocumentKey] = useState(0);
  const [port, setPort] = useState<MessagePort>();
  const [unavailable, setUnavailable] = useState(false);
  const [buttons, setButtons] = useState<VideoPosition[]>([]);
  const authorized = useMemo(() => new Set<string>(), [resolveFile]);
  const openMedia = useOpenMessageMedia();
  const press = useContext(EmbeddedContentPress);
  const insertText = useContext(WidgetTextInput);
  const receive = useEffectEvent((data: unknown) => {
    if (retiring) return;
    if (data && typeof data === "object" && "type" in data && frame.current) {
      if (data.type === "videoPositions" && "buttons" in data && Array.isArray(data.buttons)) {
        setButtons(data.buttons.filter(isVideoPosition));
        return;
      }
      if (data.type === "media" && "items" in data && Array.isArray(data.items) && "index" in data) {
        const items: MediaItem[] = [];
        let index = -1;
        for (const [i, entry] of data.items.entries()) {
          const item = widgetMedia(entry, authorized);
          if (!item) continue;
          if (i === data.index) index = items.length;
          items.push(item);
        }
        embeddedMedia.set(frame.current, items);
        if (typeof data.index === "number" && data.index >= 0) {
          setUnavailable(index < 0);
          if (index >= 0) openMedia(frame.current, index);
        }
        return;
      }
    }
    if (data === "primaryPress") {
      press?.();
      return;
    }
    if (data && typeof data === "object" && "type" in data && data.type === "insertText" && "text" in data && typeof data.text === "string") {
      if (frame.current) insertText?.(frame.current, data.text);
      return;
    }
    if (data && typeof data === "object" && "type" in data && data.type === "openLink" && "href" in data && typeof data.href === "string") {
      onOpenLink(data.href);
      return;
    }
    const iframe = frame.current;
    if (!iframe || typeof data !== "number" || !Number.isFinite(data) || data < 0) return;
    onHeight(Math.ceil(data));
    iframe.dataset.painted = "";
  });
  useLayoutEffect(() => {
    let current: MessagePort | undefined;
    let connectedWindow: Window | null = null;
    function connect(event: MessageEvent) {
      const source = frame.current?.contentWindow;
      if (!source || event.source !== source || event.data !== "unimux-html-preview" || !event.ports[0]) return;
      if (source === connectedWindow) {
        // Reload preserves WindowProxy identity. Reopen the known shell URL before
        // giving another document the widget's HTML and signed resource URLs.
        event.ports[0].close();
        current?.close();
        setButtons([]);
        setPort(undefined);
        setDocumentKey(key => key + 1);
        return;
      }
      connectedWindow = source;
      current?.close();
      frame.current?.removeAttribute("data-painted");
      current = event.ports[0];
      current.onmessage = message => receive(message.data);
      setPort(current);
    }
    window.addEventListener("message", connect);
    return () => { window.removeEventListener("message", connect); current?.close(); };
  }, []);
  const { source, start, complete, document } = widget;
  useEffect(() => {
    if (!port) return;
    return subscribeTheme(() => {
      if (frame.current) port.postMessage({ type: "theme", theme: widgetTheme(frame.current) });
    });
  }, [port]);
  useEffect(() => {
    if (retiring || !port || !frame.current) return;
    let current = true;
    void widgetMarkup({ source, start, complete, document }, async path => {
      const signed = await resolveFile(path);
      authorized.add(signed);
      return signed;
    }).then(html => {
      if (!current || !frame.current) return;
      // Standards mode allows the measured body to shrink below the frame's previous height.
      if (complete && !/^\s*<!doctype\s/i.test(html)) html = "<!doctype html>" + html;
      port.postMessage({ html, complete, theme: widgetTheme(frame.current) });
    }, () => { if (current) onError(true); });
    return () => { current = false; };
  }, [port, source, start, complete, document, resolveFile, authorized, onError, retiring]);
  return <>
    <iframe key={documentKey} ref={frame} data-media={retiring ? undefined : ""} aria-hidden={retiring || undefined}
      aria-label={retiring ? undefined : "HTML output"}
      sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={url}/>
    {!retiring && buttons.map(({ index, top, right }) => <ExpandVideo key={index} position={{ top, right }}
      onExpand={() => port?.postMessage({ type: "expandVideo", index })}/>)}
    {!retiring && unavailable && <span className="agent-widget-media-error" role="alert">Media unavailable in viewer</span>}
  </>;
}
