// Static site: lanekeeper.dev (marketing + docs), deployed to Cloudflare Pages.
import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";
import headers from "./scripts/headers.ts";

export default defineConfig({
  site: "https://lanekeeper.dev",
  output: "static",
  trailingSlash: "never",
  build: { format: "file", inlineStylesheets: "always" },
  integrations: [sitemap(), headers()],
  // Also in public/_redirects, where Cloudflare Pages answers them with a real 301.
  redirects: { "/docs": "/docs/quick-start", "/changelog": "/docs/changelog" },
  markdown: {
    shikiConfig: { theme: "css-variables", wrap: false },
  },
});
