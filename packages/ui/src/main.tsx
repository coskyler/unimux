import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { App } from "./App";
import { getDesktopHost } from "./workspaceHost";
import "./design/tokens.css";
import "./design/controls.css";
import "./styles.css";
import "./design/popup.css";
import "./dockview.css";

const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
if (themeColor) themeColor.content = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();

const root = document.getElementById("root");
if (!root) throw new Error("Missing app root");
const client = createRoot(root);
const desktop = getDesktopHost();
if (desktop) {
  void desktop.bootstrap().then((view) => client.render(<App desktop={{ host: desktop, view }} />), (error: unknown) => {
    client.render(<p className="pane-content" role="alert">Unable to open unimux. {String(error)}</p>);
  });
} else {
  client.render(<App />);
}
