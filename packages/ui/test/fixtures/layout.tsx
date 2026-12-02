import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { App } from "../../src/App";
import { getDesktopHost } from "../../src/workspaceHost";
import "../../src/design/tokens.css";
import "../../src/design/scroll.css";
import "../../src/design/controls.css";
import "../../src/styles.css";
import "../../src/design/popup.css";
import "../../src/dockview.css";
import { fixtureBoard, layoutWindows, seedPreview } from "./layoutWindows";

const root = createRoot(document.getElementById("root")!);
const host = getDesktopHost();
if (host) {
  void host.bootstrap().then(view => {
    if (view.shell.activeId === "unimux" && !Object.keys(view.board.windows).length) view.board = fixtureBoard;
    root.render(<App windows={layoutWindows} desktop={{ host, view }} />);
  });
} else {
  seedPreview();
  root.render(<App windows={layoutWindows} />);
}
