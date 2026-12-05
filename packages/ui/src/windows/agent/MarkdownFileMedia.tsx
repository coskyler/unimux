import { useEffect, useState, type ReactNode } from "react";
import { useAgentClient } from "../../agentClient/context";
import { useNearViewport } from "../../agentClient/content";
import { MediaPreviewContent } from "./AttachmentPreview";
import { WebLink } from "./WebLink";

/** Request a URL for this authored occurrence. Only an embed or a link activation reads the file. */
export function MarkdownFileMedia({sessionId, itemId, source, mimeType, online, alt, children}: {
  sessionId:string; itemId:string; source:string; mimeType:string; online:boolean; alt?:string; children?:ReactNode;
}) {
  const client = useAgentClient();
  const {ref, near} = useNearViewport<HTMLSpanElement>();
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!online || !near) return;
    let current = true;
    setFailed(false);
    void client.request("session.media.url", {sessionId, itemId, source}).then(
      result => { if (current) setUrl(result.url); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [client, sessionId, itemId, source, online, near]);

  if (alt === undefined) return <span ref={ref}>{url && !failed ? <WebLink href={url} source={source}>{children}</WebLink> :
    <span>{children}{failed && " — Media unavailable"}</span>}</span>;
  const video = mimeType.startsWith("video/");
  return <span ref={ref} className={`agent-image${video ? " agent-media-video" : ""}`}>
    <MediaPreviewContent name={alt || (video ? "Video" : "Image")} video={video} url={url} failed={failed}
      loading={online && near} caption={video} onError={() => setFailed(true)}/>
  </span>;
}
