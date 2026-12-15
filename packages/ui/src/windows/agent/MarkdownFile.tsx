import { useEffect, useState, type ReactNode } from "react";
import { previewMediaKind } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";
import { MediaPreviewContent } from "./AttachmentPreview";
import { TranscriptImage, type ImageDimensions } from "./TranscriptImage";
import { WebLink } from "./WebLink";

type FileReference = { sessionId: string; source: string };
export function MarkdownFileLink({ sessionId, source, children }: FileReference & { children: ReactNode }) {
  const client = useAgentClient();
  const resolveHref = async () => (await client.request("session.file.url", { sessionId, source })).url;
  return <WebLink source={source} resolveHref={resolveHref}>{children}</WebLink>;
}

type Props = FileReference & { online: boolean; alt: string; dimensions?: ImageDimensions };

export function MarkdownFile({ sessionId, source, online, alt, dimensions }: Props) {
  const client = useAgentClient();
  const [file, setFile] = useState<{ url: string; mimeType: string } | null>();
  const [failedPreview, setFailedPreview] = useState<string>();

  useEffect(() => {
    if (!online) return;
    let current = true;
    void client.request("session.file.url", { sessionId, source }).then(
      result => { if (current) setFile(result); },
      () => { if (current) setFile(null); },
    );
    return () => { current = false; };
  }, [client, sessionId, source, online]);

  const kind = file?.mimeType.startsWith("audio/") ? "audio" : file && previewMediaKind(file.mimeType);
  const label = alt || (kind === "video" ? "Video" : kind === "audio" ? "Audio" : "File");
  let content: ReactNode = <TranscriptImage dimensions={dimensions} imageKey={source} alt={label} placeholder={label}/>;
  if (file === null) content = <span className="agent-muted">{label} — File unavailable</span>;
  else if (file) {
    const { url } = file;
    if (failedPreview === url || !kind) {
      content = <>{alt && <span>{alt} · </span>}<WebLink href={url} source={source}>Open file</WebLink></>;
    } else if (kind === "audio") {
      content = <audio src={url} aria-label={label} controls preload="metadata" onError={() => setFailedPreview(url)}/>;
    } else {
      content = <MediaPreviewContent dimensions={dimensions} name={label} imageKey={source} video={kind === "video"} url={url} loading={false}
        caption={kind === "video"} onError={() => setFailedPreview(url)}/>;
    }
  }
  return <span data-layout-pending={online && file === undefined || undefined} className={kind === "video" ? "agent-image agent-media-video" : "agent-image"}>{content}</span>;
}
