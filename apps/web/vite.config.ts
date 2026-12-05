import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const API_PORT = Number(process.env.PROBA_API_PORT ?? 42001);
const WEB_PORT = Number(process.env.PROBA_WEB_PORT ?? 42000);

/** The browser Fiber node needs SharedArrayBuffer, so every response is cross-origin isolated. */
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  // Tailwind serves the landing page only (styles/landing.css limits its sources to pages/landing).
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: WEB_PORT,
    strictPort: true,
    headers: isolation,
    proxy: { "/api": { target: `http://127.0.0.1:${API_PORT}`, changeOrigin: false } },
  },
  // A built app served locally talks to the same API (long journeys run against a build, so edits never reload them).
  preview: { host: "127.0.0.1", port: WEB_PORT, strictPort: true, headers: isolation, proxy: { "/api": { target: `http://127.0.0.1:${API_PORT}`, changeOrigin: false } } },
  build: { target: "es2022", sourcemap: true },
  optimizeDeps: { exclude: ["@nervosnetwork/fiber-js"] },
  worker: { format: "es" },
});
