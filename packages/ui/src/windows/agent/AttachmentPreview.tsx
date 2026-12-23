import { useMediaTrigger, useOpenMessageMedia } from "./messageMedia";
import { ExpandVideo } from "./ExpandVideo";
import { File, FileArchive, FileCode, FileSpreadsheet, FileText, Image as ImageIcon, Music, Play, X } from "lucide-react";
import { useRef, useState } from "react";
import { prepareVideoPreview } from "@unimux/daemon-protocol/browser/video-preview";
import { attachmentKey, mediaDownloadUrl, previewMediaKind, type Attachment } from "@unimux/daemon-protocol";
import { TranscriptImage, type ImageDimensions } from "./TranscriptImage";
import { useAttachmentUrl } from "../../agentClient/content";
import { IconButton } from "../../design/Button";

/** The same authorized media source powers draft cards, sent cards,
 * and full assistant media. Reference-only files never request an inline URL. */
function useMediaPreview(file:Attachment,sessionId:string|undefined,online:boolean) {
  const kind = previewMediaKind(file.mimeType);
  const source = useAttachmentUrl(file,sessionId,online && !!kind);
  const [failedSource,setFailed] = useState<typeof source>();
  return {kind,url:source?.url,failed:source?.failed || !!source && failedSource === source,onError:()=>setFailed(source)};
}

function fileIcon(mimeType:string) {
  const kind = previewMediaKind(mimeType);
  if (kind === "image") return ImageIcon;
  if (kind === "video") return Play;
  if (mimeType.startsWith("audio/")) return Music;
  if (/spreadsheet|excel|text\/csv/.test(mimeType)) return FileSpreadsheet;
  if (/zip|compressed|archive|[x-]tar|rar/.test(mimeType)) return FileArchive;
  if (/json|javascript|xml|typescript|python|text\/x-/.test(mimeType)) return FileCode;
  if (mimeType.startsWith("text/") || /pdf|document|word|rtf/.test(mimeType)) return FileText;
  return File;
}

function DownloadOriginal({url, name}: {url: string; name: string}) {
  return <a className="agent-link" href={mediaDownloadUrl(url)} download target="_blank" rel="noopener noreferrer"
    aria-label={"Download " + name}>{name}</a>;
}

/** One compact card, with an optional draft-only removal action. */
export function AttachmentCard({file,sessionId,online=true,onRemove,disabled,removeSuffix}: {
  file:Attachment;sessionId?:string;online?:boolean;onRemove?():void;disabled?:boolean;removeSuffix?:string;
}) {
  const {kind,url,failed,onError} = useMediaPreview(file,sessionId,online);
  const trigger = useMediaTrigger(file.name);
  const Placeholder = fileIcon(file.mimeType);
  return <span className="agent-attachment">
    <span className="agent-attachment-thumb" {...(url && !failed && { ...trigger, role: "button", "aria-label": "View " + file.name })}>
      {url && !failed && kind === "image" ? <img src={url} alt="" decoding="async" onError={onError}/> :
        url && !failed && kind === "video" ? <><video src={url} preload="metadata" onLoadedMetadata={event => prepareVideoPreview(event.currentTarget)} muted playsInline onError={onError}/><Play className="agent-attachment-play" size={13}/></> :
        <Placeholder size={16} aria-hidden="true"/>}
    </span>
    <span className="agent-attachment-name">
      {failed && url ? <DownloadOriginal url={url} name={file.name}/> : file.name}
    </span>
    {onRemove && <IconButton aria-label={`Remove ${file.name}${removeSuffix ?? ""}`} disabled={disabled} onClick={onRemove}><X size={12}/></IconButton>}
  </span>;
}

export function MediaPreviewContent({name, imageKey, video, url, failed, loading, caption, onError, dimensions}: {
  dimensions?:ImageDimensions; name:string; imageKey:string; video:boolean; url?:string; failed?:boolean; loading:boolean; caption:boolean; onError():void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const open = useOpenMessageMedia();
  const placeholder = <span className="agent-muted">{name}{failed ? " — Media unavailable" : loading ? " — Loading media…" : ""}</span>;
  if (failed) return url ? <><DownloadOriginal url={url} name={name}/> — Preview unavailable</> : placeholder;
  if (!video) return <TranscriptImage dimensions={dimensions} imageKey={imageKey} url={url} alt={name} placeholder={placeholder} caption={caption} onError={onError}/>;
  if (!url) return placeholder;
  return <>
    <span className="agent-inline-video">
      <video ref={ref} data-media={name} src={url} aria-label={name} controls playsInline preload="metadata"
        onLoadedMetadata={event => prepareVideoPreview(event.currentTarget)} onError={onError}/>
      <ExpandVideo onExpand={() => { if (ref.current) open(ref.current); }}/>
    </span>
    {caption && <span className="agent-media-caption">{name}</span>}
  </>;
}

export function AttachmentPreview({file,sessionId,online=true}: {
  file:Attachment;sessionId?:string;online?:boolean;
}) {
  const {kind,url,failed,onError} = useMediaPreview(file,sessionId,online);
  const video = kind === "video";
  return <span className={`agent-image${video ? " agent-media-video" : ""}`}>
    <MediaPreviewContent name={file.name} imageKey={attachmentKey(file)} video={video} url={url} failed={failed} loading={online && !!kind} caption onError={onError}/>
  </span>;
}

export function AttachmentStrip({files,sessionId,online,disabled,onRemove,removeSuffix}: {
  files:readonly Attachment[];sessionId?:string;online?:boolean;disabled?:boolean;onRemove?(key:string):void;removeSuffix?:string;
}) {
  return files.length ? <div className={`agent-attachments ${onRemove ? "scroll-x" : "agent-message-attachments"}`} aria-label="Attachments">
    {files.map(file=><AttachmentCard key={attachmentKey(file)} file={file} sessionId={sessionId} online={online} disabled={disabled} removeSuffix={removeSuffix} onRemove={onRemove ? ()=>onRemove(attachmentKey(file)) : undefined}/>)}
  </div> : null;
}
