import { File, Image as ImageIcon, Play, X } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import { webLinkUrl, type Attachment } from "@unimux/agent-protocol";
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

/** One renderer for an immutable attachment, with a compact draft or inline
 * presentation. The daemon-owned URL is range-readable and never a raw path. */
export function AttachmentPreview({ file, sessionId, online = true, compact, label, inline, onRemove, disabled, removeSuffix }: {
  file: Attachment; sessionId?: string; online?: boolean; compact?: boolean; label?: string; inline?: boolean;
  onRemove?(): void; disabled?: boolean; removeSuffix?: string;
}) {
  const image = file.mimeType.startsWith("image/");
  const video = file.mimeType.startsWith("video/");
  const {ref,near} = useNearViewport<HTMLSpanElement>();
  const source = useAttachmentUrl(file,sessionId,online && near && (image || video));
  const [failedUrl,setFailed] = useState<string>();
  const url = source?.url;
  const failed = source?.failed || !!url && failedUrl === url;
  const name = label || file.name;
  const placeholder = image ? ImageIcon : video ? Play : File;
  const Placeholder = placeholder;
  if (compact) return <span className="agent-attachment" ref={ref}>
    <span className="agent-attachment-thumb" title={file.name}>
      {url && !failed && image ? <img src={url} alt="" loading="lazy" decoding="async" onError={()=>setFailed(url)}/> :
        url && !failed && video ? <><video src={url} preload="metadata" onLoadedMetadata={prepareVideoPreview} muted playsInline onError={()=>setFailed(url)}/><Play className="agent-attachment-play" size={13}/></> :
        <Placeholder size={16} aria-hidden="true"/>}
    </span>
    <span title={file.name}>{file.name}</span>
    {onRemove && <IconButton aria-label={`Remove ${file.name}${removeSuffix ?? ""}`} disabled={disabled} onClick={onRemove}><X size={12}/></IconButton>}
  </span>;
  return <span ref={ref} className={`agent-image${video ? " agent-media-video" : ""}`}>
    {url && !failed && image ? <img src={url} alt={name} loading="lazy" decoding="async" onError={()=>setFailed(url)}/> :
      url && !failed && video ? <video src={url} aria-label={name} controls playsInline preload="metadata" onLoadedMetadata={prepareVideoPreview} onError={()=>setFailed(url)}/> :
      <span className="agent-muted">{name}{image || video ? failed ? " — Media unavailable" : online && near ? " — Loading media…" : "" : ""}</span>}
    {(!inline || video) && url && !failed && (image || video) && <span className="agent-media-caption">{name}</span>}
  </span>;
}

export function AttachmentStrip({files,online,disabled,onRemove,removeSuffix}: {
  files: readonly Attachment[]; online?: boolean; disabled?: boolean; onRemove(id:string):void; removeSuffix?:string;
}) {
  return files.length ? <div className="agent-attachments scroll-x">
    {files.map(file=><AttachmentPreview key={file.id} file={file} compact online={online} disabled={disabled} removeSuffix={removeSuffix} onRemove={()=>onRemove(file.id)}/>)}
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
