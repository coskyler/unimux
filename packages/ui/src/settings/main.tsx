import { createRoot } from "react-dom/client";
import { Settings } from "./Settings";
import { initializeTheme } from "../design/theme";

initializeTheme();
createRoot(document.getElementById("root")!).render(<Settings />);
