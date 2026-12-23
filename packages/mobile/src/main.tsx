import { lightHaptic } from "./native";
import "@unimux/ui/chat.css";
import { createRoot } from "react-dom/client";
import { initializeTheme, OverlayBoundary, TooltipProvider } from "@unimux/ui/design";
import { App } from "./App";
import "./mobile.css";

initializeTheme();
const root = document.getElementById("root")!;
createRoot(root).render(
  <OverlayBoundary value={() => document.body}>
    <TooltipProvider touch={{ onHold: () => lightHaptic("impact") }}><App/></TooltipProvider>
  </OverlayBoundary>,
);
