import { useEffect, useState, type ReactNode } from "react";
import { useAgentClient } from "../../agentClient/context";
import { useNearViewport } from "../../agentClient/content";
import { MediaPreviewContent } from "./AttachmentPreview";
import { TranscriptImage, type ImageDimensions } from "./TranscriptImage";
import { WebLink } from "./WebLink";

type Props = {
  sessionId: string; source: string; online: boolean; alt?: string; children?: ReactNode; dimensions?: ImageDimensions;
};

export function MarkdownFile({ sessionId, source, online, alt, children, dimensions }: Props) {
  const client = useAgentClient();
  const { ref, near } = useNearViewport<HTMLSpanElement>();
  const [file, setFile] = useState<{ url: string; mimeType: string } | null>();
  const [failedPreview, setFailedPreview] = useState<string>();
  const embed = alt !== undefined;

  useEffect(() => {
    if (!online || !near) return;
    let current = true;
    void client.request("session.file.url", { sessionId, source }).then(
      result => { if (current) setFile(result); },
      () => { if (current) setFile(null); },
    );
    return () => { current = false; };
  }, [client, sessionId, source, online, near]);

  const kind = file?.mimeType.split("/", 1)[0];
  const label = alt || (kind === "video" ? "Video" : kind === "audio" ? "Audio" : "File");
  let content: ReactNode = embed ? <TranscriptImage dimensions={dimensions} imageKey={source} alt={label} placeholder={label}/> : children;
  if (file === null) content = <span className="agent-muted">{embed ? label : children} — File unavailable</span>;
  else if (file) {
    const { url } = file;
    if (!embed) content = <WebLink href={url} source={source}>{children}</WebLink>;
    else if (failedPreview === url || !["audio", "image", "video"].includes(kind ?? "")) {
      content = <>{alt && <span>{alt} · </span>}<WebLink href={url} source={source}>Open file</WebLink></>;
    } else if (kind === "audio") {
      content = <audio src={url} aria-label={label} controls preload="metadata" onError={() => setFailedPreview(url)}/>;
    } else {
      content = <MediaPreviewContent dimensions={dimensions} name={label} imageKey={source} video={kind === "video"} url={url} loading={false}
        caption={kind === "video"} onError={() => setFailedPreview(url)}/>;
    }
  }
  return <span ref={ref} className={embed ? (kind === "video" ? "agent-image agent-media-video" : "agent-image") : undefined}>{content}</span>;
}
