// Build settings for the browser pages: output to web/dist, and in dev send /api and /ws to the local server.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:4700",
      "/ws": { target: "ws://127.0.0.1:4700", ws: true },
    },
  },
});
