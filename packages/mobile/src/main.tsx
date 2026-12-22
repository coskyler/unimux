import "@unimux/ui/chat.css";
import { createRoot } from "react-dom/client";
import { initializeTheme, TooltipProvider } from "@unimux/ui/design";
import { App } from "./App";
import "./mobile.css";

initializeTheme();
const root = document.getElementById("root")!;
createRoot(root).render(<TooltipProvider><App/></TooltipProvider>);
