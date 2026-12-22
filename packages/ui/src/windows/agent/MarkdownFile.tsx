import { useEffect, useState, type ReactNode } from "react";
import { previewMediaKind } from "@unimux/daemon-protocol";
import { useAgentClient } from "../../agentClient/context";
import { MediaPreviewContent } from "./AttachmentPreview";
import type { ImageDimensions } from "./TranscriptImage";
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
  let content: ReactNode;
  if (file === null) {
    content = <span className="agent-muted">{label} — File unavailable</span>;
  } else if (file && (failedPreview === file.url || !kind)) {
    content = <>{alt && <span>{alt} · </span>}<WebLink href={file.url} source={source}>Open file</WebLink></>;
  } else if (file && kind === "audio") {
    content = <audio src={file.url} aria-label={label} controls preload="metadata" onError={() => setFailedPreview(file.url)}/>;
  } else {
    content = <MediaPreviewContent dimensions={dimensions} name={label} imageKey={source} video={kind === "video"} url={file?.url}
      loading={false} caption={kind === "video"} onError={() => setFailedPreview(file?.url)}/>;
  }
  return <span data-layout-pending={online && file === undefined || undefined} className={kind === "video" ? "agent-image agent-media-video" : "agent-image"}>{content}</span>;
}
