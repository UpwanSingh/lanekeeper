import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { securityHeaders } from "./headers.ts";

// A static SPA: every route falls back to index.html (Cloudflare Pages / any static host). The API's URL is
// baked in at build time from VITE_API_URL (local default: wrangler dev on 8787); the build also writes the
// security headers for that API (headers.ts).
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  return {
    plugins: [
      react(),
      securityHeaders({
        apiUrl: env.VITE_API_URL ?? "http://localhost:8787",
        sentryDsn: env.VITE_SENTRY_DSN,
        posthogHost: env.VITE_POSTHOG_KEY ? (env.VITE_POSTHOG_HOST ?? "https://us.i.posthog.com") : undefined,
      }),
    ],
    server: { port: 4321, strictPort: true },
    preview: { port: 4321, strictPort: true },
    build: { target: "es2023", sourcemap: true },
  };
});
