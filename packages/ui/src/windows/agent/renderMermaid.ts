import mermaid from "mermaid";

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

export async function diagramUrl(source: string) {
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
