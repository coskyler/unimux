import "@unimux/ui/chat.css";
import { createRoot } from "react-dom/client";
import { initializeTheme, TooltipProvider } from "@unimux/ui/design";
import { App } from "./App";
import "./mobile.css";

initializeTheme();
const root = document.getElementById("root")!;
// WKWebView can pan the layout viewport to reveal a field. Follow the
// visible rectangle instead, so the header and composer both stay reachable.
const viewport = window.visualViewport;
if (viewport) {
  const fit = () => {
    if (viewport.scale !== 1) return;
    root.style.height = viewport.height + "px";
    root.style.top = viewport.pageTop + "px";
    root.toggleAttribute("data-keyboard", viewport.height < innerHeight - 90);
  };
  viewport.addEventListener("resize", fit);
  viewport.addEventListener("scroll", fit);
  fit();
}
createRoot(root).render(<TooltipProvider><App/></TooltipProvider>);
