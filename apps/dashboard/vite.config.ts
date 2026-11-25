import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// A static SPA: every route falls back to index.html (Cloudflare Pages / any static host). The API's URL is
// baked in at build time from VITE_API_URL (local default: wrangler dev on 8787).
export default defineConfig({
  plugins: [react()],
  server: { port: 4321, strictPort: true },
  preview: { port: 4321, strictPort: true },
  build: { target: "es2023", sourcemap: true },
});
