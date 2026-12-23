import { activeEditor, lightHaptic } from "./native";
import "@unimux/ui/chat.css";
import { createRoot } from "react-dom/client";
import { initializeTheme, OverlayBoundary, TooltipProvider, TouchControls } from "@unimux/ui/design";
import { App } from "./App";
import "./mobile.css";

initializeTheme();
const root = document.getElementById("root")!;
createRoot(root).render(
  <OverlayBoundary value={() => document.body}>
    <TouchControls value={{ activeEditor, onHold: () => lightHaptic("impact") }}>
      <TooltipProvider><App/></TooltipProvider>
    </TouchControls>
  </OverlayBoundary>,
);
