import { useContext, useEffect, useState, type ReactNode } from "react";
import { TranscriptImage } from "./TranscriptImage";
import { ItemLayoutSizesContext } from "./transcriptLayout";

export default function MermaidDiagram({source, complete, children}: {source: string; complete: boolean; children: ReactNode}) {
  const key = "mermaid:" + source;
  const measured = useContext(ItemLayoutSizesContext)?.images.has(key);
  const [diagram, setDiagram] = useState<{ url: string; blob: Blob }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!complete) return;
    let active = true;
    let owned: string | undefined;
    void import("./renderMermaid").then(module => active ? module.diagramBlob(source) : undefined).then(async blob => {
      if (!blob || !active) return;
      owned = URL.createObjectURL(blob);
      const image = new Image();
      image.src = owned;
      await image.decode();
      if (active) setDiagram({ url: owned, blob });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (owned) URL.revokeObjectURL(owned); };
  }, [source, complete]);
  if (failed) return children;
  return <>
    <div className="sr-only">{children}</div>
    <div className="agent-image agent-mermaid" data-layout-pending={complete && !diagram && !measured || undefined}>
      <TranscriptImage imageKey={key} url={diagram?.url} blob={diagram?.blob} alt="Mermaid diagram" onError={() => setFailed(true)}/>
    </div>
  </>;
}
