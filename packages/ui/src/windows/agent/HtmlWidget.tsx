import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAgentClient } from "../../agentClient/context";
import { ItemLayoutSizesContext } from "./transcriptLayout";
import { widgetMarkup, type WidgetSegment } from "./markdownHtml";

export function HtmlWidget({ widget, sessionId, online }: { widget: WidgetSegment; sessionId: string; online: boolean }) {
  const client = useAgentClient();
  const sizes = useContext(ItemLayoutSizesContext)?.widgets;
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [port, setPort] = useState<MessagePort>();
  const sizeKey = widget.start;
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
  useLayoutEffect(() => {
    const cached = sizes?.get(sizeKey);
    if (frame.current && cached && Math.abs(cached.width - frame.current.clientWidth) < 1)
      frame.current.style.height = cached.height + "px";
  }, [sizes, sizeKey, url]);
  const resize = useEffectEvent((data: unknown) => {
    const iframe = frame.current;
    if (!iframe || typeof data !== "number" || !Number.isFinite(data) || data < 0) return;
    const height = Math.ceil(data);
    iframe.style.height = height + "px";
    if (iframe.clientWidth) sizes?.set(sizeKey, { width: iframe.clientWidth, height });
  });
  useLayoutEffect(() => {
    let current: MessagePort | undefined;
    // Dockview can detach and reinsert the same iframe DOM node. Each new
    // browsing context announces its own port, even if React stayed mounted.
    function connect(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.data !== "unimux-html-preview" || !event.ports[0]) return;
      current?.close();
      current = event.ports[0];
      current.onmessage = message => resize(message.data);
      setPort(current);
    }
    window.addEventListener("message", connect);
    return () => { window.removeEventListener("message", connect); current?.close(); };
  }, []);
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
  const { source, start, complete, document } = widget;
  useEffect(() => {
    if (!port || !frame.current) return;
    let current = true;
    const style = getComputedStyle(frame.current);
    const theme = { color: style.color, font: style.font || style.fontSize + " " + style.fontFamily, scheme: style.colorScheme };
    void widgetMarkup({ source, start, complete, document }, resolveFile).then(html => {
      if (!current) return;
      // Standards mode allows the measured body to shrink below the frame's previous height.
      if (complete && !/^\s*<!doctype\s/i.test(html)) html = "<!doctype html>" + html;
      port.postMessage({ html, complete, theme });
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [port, source, start, complete, document, resolveFile]);
  if (failed) return <span role="status">HTML preview unavailable</span>;
  return <iframe key={url} ref={frame} title="HTML output" className="agent-html-widget"
    sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" src={url}/>;
}
