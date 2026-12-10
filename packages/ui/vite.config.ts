import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { initialThemeScript } from "./src/design/theme.ts";

export default defineConfig({
  plugins: [react(), {
    name: "unimux-initial-theme",
    transformIndexHtml: () => [{ tag: "script", children: initialThemeScript, injectTo: "head-prepend" }],
  }],
  build: { rolldownOptions: { input: ["index.html", "settings.html"] } },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  clearScreen: false,
});
