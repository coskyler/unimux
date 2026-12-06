import mermaid from "mermaid";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { TranscriptImage } from "./TranscriptImage";
import { ItemLayoutSizesContext } from "./transcriptLayout";

const style = getComputedStyle(document.documentElement);
const token = (name: string) => style.getPropertyValue(name).trim();
mermaid.initialize({
  startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, htmlLabels: false,
  maxTextSize: Number.MAX_SAFE_INTEGER, maxEdges: Number.MAX_SAFE_INTEGER,
  theme: "base", themeVariables: {
    darkMode: true, fontFamily: token("--font-ui"), background: token("--surface"),
    primaryColor: token("--surface-selected"), primaryTextColor: token("--text"),
    primaryBorderColor: token("--border-strong"), lineColor: token("--text-muted"),
    secondaryColor: token("--surface"), tertiaryColor: token("--canvas"),
  },
});

async function diagramUrl(source: string) {
  const stage = document.createElement("div");
  stage.className = "agent-mermaid-measure";
  stage.inert = true;
  document.body.append(stage);
  try {
    const {svg} = await mermaid.render("mermaid-" + crypto.randomUUID(), source, stage);
    const document = new DOMParser().parseFromString(svg, "image/svg+xml");
    const root = document.documentElement;
    if (!(root instanceof SVGSVGElement)) throw new Error("Invalid diagram");
    const box = root.viewBox.baseVal;
    if (box.width && box.height) {
      root.setAttribute("width", String(box.width));
      root.setAttribute("height", String(box.height));
    }
    return URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], {type: "image/svg+xml"}));
  } finally {
    stage.remove();
  }
}

export default function MermaidDiagram({source, children}: {source: string; children: ReactNode}) {
  const key = "mermaid:" + source;
  const measured = useContext(ItemLayoutSizesContext)?.images.has(key);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let owned: string | undefined;
    void diagramUrl(source).then(async result => {
      if (!active) { URL.revokeObjectURL(result); return; }
      owned = result;
      const image = new Image();
      image.src = result;
      await image.decode();
      if (active) setUrl(result);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (owned) URL.revokeObjectURL(owned); };
  }, [source]);
  if (failed || (!url && !measured)) return children;
  return <>
    <div className="sr-only">{children}</div>
    <div className="agent-image agent-mermaid">
      <TranscriptImage imageKey={key} url={url} alt="Mermaid diagram" onError={() => setFailed(true)}/>
    </div>
  </>;
}
