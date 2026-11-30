import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { AgentClient } from "./agentClient/client";
import { AgentClientContext } from "./agentClient/context";
import { getAgentTransport } from "./agentClient/transport";
import { Providers } from "./providers/Providers";
import { App } from "./App";
import { getDesktopHost, type DesktopWorkspace } from "./workspaceHost";
import "./design/tokens.css";
import "./design/controls.css";
import "./design/dialog.css";
import "./styles.css";
import "./design/popup.css";
import "./dockview.css";

const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
if (themeColor) themeColor.content = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();

const root = document.getElementById("root");
if (!root) throw new Error("Missing app root");
const client = createRoot(root);
const agentClient = new AgentClient(getAgentTransport());
function render(desktop?: DesktopWorkspace) {
  client.render(<AgentClientContext value={agentClient}><Providers><App desktop={desktop} /></Providers></AgentClientContext>);
}
const desktop = getDesktopHost();
if (desktop) {
  void desktop.bootstrap().then((view) => render({ host: desktop, view }), (error: unknown) => {
    client.render(<p className="pane-content" role="alert">Unable to open unimux. {String(error)}</p>);
  });
} else {
  render();
}
