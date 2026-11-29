import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { App } from "../../src/App";
import { getDesktopHost } from "../../src/workspaceHost";
import "../../src/design/tokens.css";
import "../../src/design/controls.css";
import "../../src/styles.css";
import "../../src/design/popup.css";
import "../../src/dockview.css";
import { layoutWindows } from "./layoutWindows";

const root = createRoot(document.getElementById("root")!);
const host = getDesktopHost();
if (host) {
  void host.bootstrap().then((view) => root.render(<App windows={layoutWindows} desktop={{ host, view }} />));
} else {
  root.render(<App windows={layoutWindows} />);
}
