import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 1421, strictPort: true },
  resolve: { dedupe: ["react", "react-dom"] },
  build: { target: "safari18" },
  clearScreen: false,
});
