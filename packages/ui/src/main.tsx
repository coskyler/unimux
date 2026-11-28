import { createRoot } from "react-dom/client";
import "dockview-react/dist/styles/dockview.css";
import { App } from "./App";
import "./design/tokens.css";
import "./design/controls.css";
import "./styles.css";
import "./design/popup.css";
import "./dockview.css";

const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
if (themeColor) themeColor.content = getComputedStyle(document.documentElement).getPropertyValue("--sidebar").trim();

const root = document.getElementById("root");
if (!root) throw new Error("Missing app root");
createRoot(root).render(<App />);
