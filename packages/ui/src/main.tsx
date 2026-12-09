import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { AgentClient } from "./agentClient/client";
import { AgentClientContext } from "./agentClient/context";
import { getAgentTransport } from "./agentClient/transport";
import { Providers } from "./providers/Providers";
import { App } from "./App";
import { createAppWindows } from "./windows/appWindows";
import { getDesktopHost, type DesktopWorkspace } from "./workspaceHost";
import "./design/tokens.css";
import "./design/scroll.css";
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
const transport = getAgentTransport();
const agentClient = new AgentClient(transport);
const desktop = getDesktopHost();

// Browser-only previews have no agent connection or local filesystem access.
void Promise.all([transport?.homeDirectory() ?? "~", desktop?.bootstrap()]).then(([homeDirectory, view]) => {
  const windows = createAppWindows(homeDirectory, agentClient);
  const workspace: DesktopWorkspace | undefined = desktop && view ? { host: desktop, view } : undefined;
  client.render(<AgentClientContext value={agentClient}><Providers><App controlClient={agentClient} windows={windows} desktop={workspace} /></Providers></AgentClientContext>);
}).catch((error: unknown) => {
  void desktop?.startupFailed().catch(console.error);
  client.render(<p className="pane-content scroll-y scroll-isolated" role="alert">Unable to open unimux. {String(error)}</p>);
});
