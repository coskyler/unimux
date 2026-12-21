import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { HostRegistry } from "./agentClient/hosts";
import { HostProvider } from "./agentClient/HostContext";
import { getAgentTransport } from "./agentClient/transport";
import { Providers } from "./providers/Providers";
import { App } from "./App";
import { createAppWindows } from "./windows/appWindows";
import { getDesktopHost, type DesktopWorkspace } from "./workspaceHost";
import "./design/tokens.css";
import { initializeTheme } from "./design/theme";
import "./design/scroll.css";
import "./design/controls.css";
import "./design/dialog.css";
import "./styles.css";
import "./design/popup.css";
import "./dockview.css";

initializeTheme();

const root = document.getElementById("root");
if (!root) throw new Error("Missing app root");
const client = createRoot(root);
const transport = getAgentTransport();
const desktop = getDesktopHost();

// Browser-only previews have no agent connection or local filesystem access.
void Promise.all([transport?.homeDirectory() ?? "~", desktop?.bootstrap()]).then(([homeDirectory, view]) => {
  const hosts = new HostRegistry(transport, homeDirectory);
  const agentClient = hosts.local;
  const windows = createAppWindows(homeDirectory, agentClient);
  const workspace: DesktopWorkspace | undefined = desktop && view ? { host: desktop, view } : undefined;
  client.render(<HostProvider hosts={hosts}><Providers><App agentClient={agentClient} windows={windows} desktop={workspace} /></Providers></HostProvider>);
}).catch((error: unknown) => {
  void desktop?.startupFailed().catch(console.error);
  client.render(<p className="pane-content scroll-y scroll-isolated" role="alert">Unable to open unimux. {String(error)}</p>);
});
