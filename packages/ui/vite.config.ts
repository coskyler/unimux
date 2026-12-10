import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: { rolldownOptions: { input: ["index.html", "settings.html"] } },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  clearScreen: false,
});
