import { createRoot } from "react-dom/client";
import { AgentClient } from "../agentClient/client";
import { AgentClientContext } from "../agentClient/context";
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
createRoot(document.getElementById("root")!).render(
  <AgentClientContext value={new AgentClient(getAgentTransport())}><TooltipProvider><Providers><Settings /></Providers></TooltipProvider></AgentClientContext>,
);
