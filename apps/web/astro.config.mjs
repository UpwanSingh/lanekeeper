// Static site: lanekeeper.dev (marketing + docs), deployed to Cloudflare Pages.
import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://lanekeeper.dev",
  output: "static",
  trailingSlash: "never",
  build: { format: "file", inlineStylesheets: "always" },
  integrations: [sitemap()],
  redirects: { "/docs": "/docs/quick-start" },
  markdown: {
    shikiConfig: { theme: "css-variables", wrap: false },
  },
});
