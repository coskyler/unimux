import { createRoot } from "react-dom/client";
import { AgentClient } from "../agentClient/client";
import { AgentClientContext } from "../agentClient/context";
import { getAgentTransport } from "../agentClient/transport";
import { Settings } from "./Settings";
import "../design/tokens.css";
import "../design/scroll.css";
import "../design/controls.css";
import "../styles.css";
import "./settings.css";

createRoot(document.getElementById("root")!).render(
  <AgentClientContext value={new AgentClient(getAgentTransport())}><Settings /></AgentClientContext>,
);
