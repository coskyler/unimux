import { useEffect, useState } from "react";
import type { Attachment } from "@unimux/agent-protocol";
import { useAgentClient } from "../../agentClient/context";

export function AttachmentImage({ sessionId, file, online }: {sessionId:string; file:Attachment; online:boolean}) {
  const client = useAgentClient();
  const [url,setUrl] = useState<string>();
  const [failed,setFailed] = useState(false);
  useEffect(() => {
    if (!online || !file.mimeType.startsWith("image/")) return;
    let disposed = false;
    let objectUrl: string | undefined;
    setFailed(false);
    void (async () => {
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let offset = 0;
      while (offset < file.size && !disposed) {
        const {data} = await client.request("attachment.read",{sessionId,attachmentId:file.id,offset});
        const bytes = Uint8Array.from(atob(data),char=>char.charCodeAt(0));
        if (!bytes.length || offset+bytes.length > file.size) throw new Error("Incomplete image");
        chunks.push(bytes);
        offset += bytes.length;
      }
      if (disposed) return;
      objectUrl = URL.createObjectURL(new Blob(chunks,{type:file.mimeType}));
      setUrl(objectUrl);
    })().catch(()=>{if (!disposed) setFailed(true);});
    return () => { disposed=true; if (objectUrl) URL.revokeObjectURL(objectUrl); setUrl(undefined); };
  },[client,sessionId,file.id,file.size,file.mimeType,online]);
  if (!file.mimeType.startsWith("image/")) return <p className="agent-muted">{file.name}</p>;
  return url ? <figure className="agent-image"><img src={url} alt={file.name} onError={()=>{setFailed(true);setUrl(undefined);}}/><figcaption>{file.name}</figcaption></figure> :
    <p className="agent-muted">{file.name}{failed ? " — Image unavailable" : online ? " — Loading image…" : ""}</p>;
}
