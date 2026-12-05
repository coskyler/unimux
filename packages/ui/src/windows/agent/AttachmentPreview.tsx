import { File, FileArchive, FileCode, FileSpreadsheet, FileText, Image as ImageIcon, Music, Play, X } from "lucide-react";
import { createContext, useContext, useState, type ReactNode, type SyntheticEvent } from "react";
import { attachmentKey, isPreviewMedia, webLinkUrl, type Attachment } from "@unimux/agent-protocol";
import { TranscriptImage } from "./TranscriptImage";
import { WebLink } from "./WebLink";
import { useAttachmentUrl, useNearViewport } from "../../agentClient/content";
import { Button, IconButton } from "../../design/Button";

// Like T3, seek just far enough to acquire a first frame without autoplaying
// or asking the browser to preload an entire video.
function prepareVideoPreview(event: SyntheticEvent<HTMLVideoElement>) {
  const video = event.currentTarget;
  if (!video.paused || video.seeking || video.currentTime !== 0 || video.played.length ||
      !Number.isFinite(video.duration) || video.duration <= 0) return;
  try { video.currentTime = Math.min(0.1, video.duration / 2); } catch { /* Native Play remains available. */ }
}

/** The same lazy, authorized media source powers draft cards, sent cards,
 * and full assistant media. Reference-only files never request an inline URL. */
function useMediaPreview(file:Attachment,sessionId:string|undefined,online:boolean) {
  const image = isPreviewMedia(file.mimeType) && file.mimeType.startsWith("image/");
  const video = isPreviewMedia(file.mimeType) && file.mimeType.startsWith("video/");
  const {ref,near} = useNearViewport<HTMLSpanElement>(image || video);
  const source = useAttachmentUrl(file,sessionId,online && near && (image || video));
  const [failedUrl,setFailed] = useState<string>();
  const url = source?.url;
  return {ref,near,image,video,url,failed:source?.failed || !!url && failedUrl === url,onError:()=>setFailed(url)};
}

function fileIcon(mimeType:string) {
  if (mimeType.startsWith("image/")) return ImageIcon;
  if (mimeType.startsWith("video/")) return Play;
  if (mimeType.startsWith("audio/")) return Music;
  if (/spreadsheet|excel|text\/csv/.test(mimeType)) return FileSpreadsheet;
  if (/zip|compressed|archive|[x-]tar|rar/.test(mimeType)) return FileArchive;
  if (/json|javascript|xml|typescript|python|text\/x-/.test(mimeType)) return FileCode;
  if (mimeType.startsWith("text/") || /pdf|document|word|rtf/.test(mimeType)) return FileText;
  return File;
}

/** One compact card, with an optional draft-only removal action. */
export function AttachmentCard({file,sessionId,online=true,onRemove,disabled,removeSuffix}: {
  file:Attachment;sessionId?:string;online?:boolean;onRemove?():void;disabled?:boolean;removeSuffix?:string;
}) {
  const {ref,image,video,url,failed,onError} = useMediaPreview(file,sessionId,online);
  const Placeholder = fileIcon(file.mimeType);
  return <span className="agent-attachment" ref={ref}>
    <span className="agent-attachment-thumb" title={file.mimeType}>
      {url && !failed && image ? <img src={url} alt="" loading="lazy" decoding="async" onError={onError}/> :
        url && !failed && video ? <><video src={url} preload="metadata" onLoadedMetadata={prepareVideoPreview} muted playsInline onError={onError}/><Play className="agent-attachment-play" size={13}/></> :
        <Placeholder size={16} aria-hidden="true"/>}
    </span>
    <span className="agent-attachment-name" title={file.name}>{file.name}</span>
    {onRemove && <IconButton aria-label={`Remove ${file.name}${removeSuffix ?? ""}`} disabled={disabled} onClick={onRemove}><X size={12}/></IconButton>}
  </span>;
}

export function MediaPreviewContent({name, imageKey, video, url, failed, loading, caption, onError}: {
  name:string; imageKey:string; video:boolean; url?:string; failed?:boolean; loading:boolean; caption:boolean; onError():void;
}) {
  const placeholder = <span className="agent-muted">{name}{failed ? " — Media unavailable" : loading ? " — Loading media…" : ""}</span>;
  if (failed) return placeholder;
  if (!video) return <TranscriptImage imageKey={imageKey} url={url} alt={name} placeholder={placeholder} caption={caption} onError={onError}/>;
  if (!url) return placeholder;
  return <>
    <video src={url} aria-label={name} controls playsInline preload="metadata" onLoadedMetadata={prepareVideoPreview} onError={onError}/>
    {caption && <span className="agent-media-caption">{name}</span>}
  </>;
}

export function AttachmentPreview({file,sessionId,online=true}: {
  file:Attachment;sessionId?:string;online?:boolean;
}) {
  const {ref,near,image,video,url,failed,onError} = useMediaPreview(file,sessionId,online);
  return <span ref={ref} className={`agent-image${video ? " agent-media-video" : ""}`}>
    <MediaPreviewContent name={file.name} imageKey={attachmentKey(file)} video={video} url={url} failed={failed} loading={online && near && (image || video)} caption onError={onError}/>
  </span>;
}

export function AttachmentStrip({files,sessionId,online,disabled,onRemove,removeSuffix}: {
  files:readonly Attachment[];sessionId?:string;online?:boolean;disabled?:boolean;onRemove?(key:string):void;removeSuffix?:string;
}) {
  return files.length ? <div className={`agent-attachments ${onRemove ? "scroll-x" : "agent-message-attachments"}`} aria-label="Attachments">
    {files.map(file=><AttachmentCard key={attachmentKey(file)} file={file} sessionId={sessionId} online={online} disabled={disabled} removeSuffix={removeSuffix} onRemove={onRemove ? ()=>onRemove(attachmentKey(file)) : undefined}/>)}
  </div> : null;
}

const RemoteImageConsent = createContext<{ loaded: ReadonlySet<string>; allow(key: string): void } | null>(null);

export function TranscriptRemoteImages({ children }: { children: ReactNode }) {
  const [loaded, setLoaded] = useState(() => new Set<string>());
  return <RemoteImageConsent value={{loaded, allow: key => setLoaded(current => new Set(current).add(key))}}>
    {children}
  </RemoteImageConsent>;
}

/** Remote media is a separate, explicit user action. Never fetch a model-supplied
 * URL from the daemon or automatically contact the remote origin. */
export function ExternalImage({src,alt,itemId}:{src:string;alt:string;itemId:string}) {
  const url = webLinkUrl(src);
  const consent = useContext(RemoteImageConsent);
  const key = JSON.stringify([itemId, url?.href]);
  const [failed,setFailed] = useState(false);
  const label = alt || "Image";
  if (!url) return <span>{label} — Media unavailable</span>;
  if (url.protocol !== "https:" || failed) return <WebLink href={src}>{label}</WebLink>;
  return <span className="agent-image">
    <TranscriptImage imageKey={url.href} url={consent?.loaded.has(key) ? url.href : undefined} alt={label} referrerPolicy="no-referrer" onError={()=>setFailed(true)}
      placeholder={<Button variant="ghost" className="agent-external-media" onClick={()=>consent?.allow(key)}><ImageIcon size={16}/><span>{label}</span><small>Load image · {url.hostname}</small></Button>}/>
  </span>;
}
