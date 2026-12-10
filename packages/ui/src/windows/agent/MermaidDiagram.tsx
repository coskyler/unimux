import { useContext, useEffect, useState, type ReactNode } from "react";
import { TranscriptImage } from "./TranscriptImage";
import { ItemLayoutSizesContext } from "./transcriptLayout";

export default function MermaidDiagram({source, complete, children}: {source: string; complete: boolean; children: ReactNode}) {
  const key = "mermaid:" + source;
  const measured = useContext(ItemLayoutSizesContext)?.images.has(key);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!complete) return;
    let active = true;
    let owned: string | undefined;
    void import("./renderMermaid").then(module => active ? module.diagramUrl(source) : undefined).then(async result => {
      if (!result) return;
      if (!active) { URL.revokeObjectURL(result); return; }
      owned = result;
      const image = new Image();
      image.src = result;
      await image.decode();
      if (active) setUrl(result);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (owned) URL.revokeObjectURL(owned); };
  }, [source, complete]);
  if (failed) return children;
  return <>
    <div className="sr-only">{children}</div>
    <div className="agent-image agent-mermaid" data-layout-pending={complete && !url && !measured || undefined}>
      <TranscriptImage imageKey={key} url={url} alt="Mermaid diagram" onError={() => setFailed(true)}/>
    </div>
  </>;
}
