import { ChevronLeft, ChevronRight, Download, ExternalLink, Maximize, Minus, Plus, X, type LucideIcon } from "lucide-react";
import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { mediaDownloadUrl } from "@unimux/daemon-protocol";
import { useAgentClient } from "../agentClient/context";
import { IconButton } from "../design/Button";
import { ModalDialog } from "../design/Dialog";
import { Tooltip } from "../design/Tooltip";
import "./viewer.css";

export type MediaItem = { kind: "image" | "video"; source: string | Blob; label: string; time?: number };
type Gallery = { items: MediaItem[]; index: number };
export const OpenMedia = createContext<(gallery: Gallery) => void>(() => {});

export function MediaViewerProvider({ children }: { children: ReactNode }) {
  const [gallery, setGallery] = useState<Gallery>();
  return <OpenMedia value={setGallery}>
    {children}
    {gallery && <MediaViewer gallery={gallery} close={() => setGallery(undefined)}/>}
  </OpenMedia>;
}

function Action({ label, icon: Icon, run, disabled }: {
  label: string; icon: LucideIcon; run(): void; disabled?: boolean;
}) {
  return <Tooltip content={label} placement="bottom">
    <IconButton aria-label={label} onClick={run} disabled={disabled}><Icon size={18}/></IconButton>
  </Tooltip>;
}

const fit = { scale: 1, x: 0, y: 0 };
const minScale = 0.25;
const maxScale = 20;
function MediaViewer({ gallery, close }: { gallery: Gallery; close(): void }) {
  const client = useAgentClient();
  const [index, select] = useState(gallery.index);
  const item = gallery.items[index]!;
  const [view, setView] = useState(fit);
  const [failed, setFailed] = useState(false);
  const [linkError, setLinkError] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number }>(undefined);
  const [idle, setIdle] = useState(false);
  const timer = useRef<number>(undefined);
  const wake = useCallback(() => {
    setIdle(false);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setIdle(true), 2400);
  }, []);
  useEffect(() => {
    wake();
    return () => window.clearTimeout(timer.current);
  }, [wake]);

  const [objectUrl, setObjectUrl] = useState<{ source: Blob; url: string }>();
  useLayoutEffect(() => {
    if (typeof item.source === "string") return;
    const url = URL.createObjectURL(item.source);
    setObjectUrl({ source: item.source, url });
    return () => { URL.revokeObjectURL(url); setObjectUrl(undefined); };
  }, [item]);
  const src = typeof item.source === "string" ? item.source : objectUrl?.source === item.source ? objectUrl.url : undefined;
  const external = src && /^https?:/.test(src) ? src : undefined;
  const download = external ? external.startsWith("http://127.0.0.1:") ? mediaDownloadUrl(external) : undefined : src;
  const zoomable = item.kind === "image" && !failed;

  function focusStage() {
    stage.current?.focus({ preventScroll: true });
  }
  function move(delta: number) {
    if (!gallery.items[index + delta]) return;
    drag.current = undefined;
    setView(fit);
    setFailed(false);
    setLinkError(false);
    select(index + delta);
    focusStage();
  }
  function constrain(scale: number, x: number, y: number) {
    if (scale <= fit.scale) return { scale, x: 0, y: 0 };
    const clamp = (offset: number, size: number) => {
      const limit = size * (scale - fit.scale) / 2;
      return Math.min(limit, Math.max(-limit, offset));
    };
    return { scale, x: clamp(x, image.current?.width ?? 0), y: clamp(y, image.current?.height ?? 0) };
  }
  function zoom(factor: number, x = 0, y = 0) {
    if (!zoomable) return;
    setView(current => {
      const scale = Math.max(minScale, Math.min(maxScale, current.scale * factor));
      return constrain(scale, x + (current.x - x) * scale / current.scale, y + (current.y - y) * scale / current.scale);
    });
  }
  function togglePlayback() {
    const video = stage.current?.querySelector("video");
    if (!video) return;
    if (!video.paused) return video.pause();
    void video.play().catch(error => {
      if (video.isConnected && error.name !== "AbortError") setFailed(true);
    });
  }
  const videoRef = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, []);
  return <ModalDialog className="media-viewer" aria-label="Media viewer" onDismiss={close}
    initialFocus={stage} data-idle={idle || undefined} onPointerMove={wake} onPointerDown={wake}
    onBlur={event => {
      // A native seek can leave keyboard events targeting the page outside the dialog.
      if (!event.relatedTarget) queueMicrotask(() => {
        if (document.activeElement === document.body) focusStage();
      });
    }}
    onKeyDownCapture={event => {
      wake();
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === "ArrowRight") move(1);
      else if (event.key === "ArrowLeft") move(-1);
      else if (event.key === " " && event.target === stage.current && item.kind === "video") {
        if (!event.repeat) togglePlayback();
      } else if (event.key === "+" || event.key === "=") zoom(1.5);
      else if (event.key === "-") zoom(1/1.5);
      else if (event.key === "0") setView(fit);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }}>
    <div ref={stage} tabIndex={-1} className="media-stage"
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      onWheel={event => {
        wake();
        const rect = event.currentTarget.getBoundingClientRect();
        zoom(Math.exp(-event.deltaY * 0.002), event.clientX - rect.width / 2, event.clientY - rect.height / 2);
      }}>
      {failed ? <span role="alert">Media unavailable</span> : item.kind === "image" ?
        <img key={index} ref={image} src={src} alt={item.label} draggable={false} referrerPolicy="no-referrer"
          onLoad={({ currentTarget: img }) => img.style.setProperty("--ratio", String(img.naturalWidth / img.naturalHeight))}
          onError={() => setFailed(true)} onDoubleClick={() => setView(fit)}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, cursor: view.scale > fit.scale ? "grab" : "default" }}
          onPointerDown={event => {
            if (view.scale <= fit.scale || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX - view.x, y: event.clientY - view.y };
          }}
          onPointerMove={event => {
            if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId))
              setView(constrain(view.scale, event.clientX - drag.current.x, event.clientY - drag.current.y));
          }}
          onLostPointerCapture={() => { drag.current = undefined; }}/> :
        <video key={index} ref={videoRef} src={src} aria-label={item.label} controls playsInline tabIndex={-1}
          onFocus={focusStage}
          onLoadedMetadata={({ currentTarget: video }) => {
            video.style.setProperty("--ratio", String(video.videoWidth / video.videoHeight));
            if (item.time) video.currentTime = item.time;
          }}
          onError={() => setFailed(true)}/>}
    </div>
    <div className="media-toolbar">
      <span aria-live="polite">{index + 1} / {gallery.items.length}</span>
      {zoomable && <>
        <Action label="Zoom out" icon={Minus} disabled={view.scale <= minScale} run={() => zoom(1/1.5)}/>
        <Action label="Zoom in" icon={Plus} disabled={view.scale >= maxScale} run={() => zoom(1.5)}/>
        <Action label="Fit image" icon={Maximize} run={() => setView(fit)}/>
      </>}
      {download && <Action label="Download" icon={Download} run={() => {
        const anchor = document.createElement("a");
        anchor.href = download;
        anchor.download = "";
        // Keep a missing file or a retired daemon from navigating the app away.
        if (external) {
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
        }
        anchor.click();
      }}/>}
      {external && <Action label="Open in browser" icon={ExternalLink} run={() => {
        setLinkError(false);
        void client.openExternalLink(external).catch(() => setLinkError(true));
      }}/>}
      <Action label="Close viewer" icon={X} run={close}/>
    </div>
    {linkError && <span className="media-error" role="alert">Couldn’t open in browser</span>}
    {gallery.items.length > 1 && <>
      <div className="media-previous"><Action label="Previous media" icon={ChevronLeft} disabled={!index} run={() => move(-1)}/></div>
      <div className="media-next"><Action label="Next media" icon={ChevronRight} disabled={index === gallery.items.length - 1} run={() => move(1)}/></div>
    </>}
  </ModalDialog>;
}
