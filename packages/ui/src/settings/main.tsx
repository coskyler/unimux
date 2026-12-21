import { createRoot } from "react-dom/client";
import { HostRegistry } from "../agentClient/hosts";
import { HostProvider } from "../agentClient/HostContext";
import { getAgentTransport } from "../agentClient/transport";
import { TooltipProvider } from "../design/Tooltip";
import "../design/popup.css";
import { Providers } from "../providers/Providers";
import { Settings } from "./Settings";
import "../design/tokens.css";
import { initializeTheme } from "../design/theme";
import "../design/scroll.css";
import "../design/controls.css";
import "../design/dialog.css";
import "../styles.css";
import "./settings.css";

initializeTheme();
const hosts = new HostRegistry(getAgentTransport());
createRoot(document.getElementById("root")!).render(
  <HostProvider hosts={hosts}><TooltipProvider><Providers><Settings /></Providers></TooltipProvider></HostProvider>,
);
