import { File, FileArchive, FileCode, FileSpreadsheet, FileText, Image as ImageIcon, Music, Play, X } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import { attachmentKey, isPreviewMedia, webLinkUrl, type Attachment } from "@unimux/agent-protocol";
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

/** Full-sized assistant media retains its existing inline presentation. */
export function AttachmentPreview({file,sessionId,online=true,label,inline}: {
  file:Attachment;sessionId?:string;online?:boolean;label?:string;inline?:boolean;
}) {
  const {ref,near,image,video,url,failed,onError} = useMediaPreview(file,sessionId,online);
  const name = label || file.name;
  return <span ref={ref} className={`agent-image${video ? " agent-media-video" : ""}`}>
    {url && !failed && image ? <img src={url} alt={name} loading="lazy" decoding="async" onError={onError}/> :
      url && !failed && video ? <video src={url} aria-label={name} controls playsInline preload="metadata" onLoadedMetadata={prepareVideoPreview} onError={onError}/> :
      <span className="agent-muted">{name}{image || video ? failed ? " — Media unavailable" : online && near ? " — Loading media…" : "" : ""}</span>}
    {(!inline || video) && url && !failed && (image || video) && <span className="agent-media-caption">{name}</span>}
  </span>;
}

export function AttachmentStrip({files,sessionId,online,disabled,onRemove,removeSuffix}: {
  files:readonly Attachment[];sessionId?:string;online?:boolean;disabled?:boolean;onRemove?(key:string):void;removeSuffix?:string;
}) {
  return files.length ? <div className={`agent-attachments ${onRemove ? "scroll-x" : "agent-message-attachments"}`} aria-label="Attachments">
    {files.map(file=><AttachmentCard key={attachmentKey(file)} file={file} sessionId={sessionId} online={online} disabled={disabled} removeSuffix={removeSuffix} onRemove={onRemove ? ()=>onRemove(attachmentKey(file)) : undefined}/>)}
  </div> : null;
}

/** Remote media is a separate, explicit user action. Never fetch a model-supplied
 * URL from the daemon or automatically contact the remote origin. */
export function ExternalImage({src,alt}:{src:string;alt:string}) {
  const url = webLinkUrl(src);
  const [requested,setRequested] = useState(false);
  const [failed,setFailed] = useState(false);
  const label = alt || "Image";
  if (!url) return <span>{label} — Media unavailable</span>;
  if (url.protocol !== "https:" || failed) return <WebLink href={src}>{label}</WebLink>;
  return <span className="agent-image">
    {requested ? <img src={url.href} alt={label} referrerPolicy="no-referrer" loading="lazy" decoding="async" onError={()=>setFailed(true)}/> :
      <Button variant="ghost" className="agent-external-media" onClick={()=>setRequested(true)}><ImageIcon size={16}/><span>{label}</span><small>Load image · {url.hostname}</small></Button>}
  </span>;
}
