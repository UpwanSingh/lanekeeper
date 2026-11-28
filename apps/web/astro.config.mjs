// Static site (marketing + docs), deployed to Cloudflare Pages. The origin comes from SITE_URL (scripts/site-url.ts).
import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";
import headers from "./scripts/headers.ts";
import { withLastmod } from "./scripts/lastmod.ts";
import { siteUrl } from "./scripts/site-url.ts";

export default defineConfig({
  site: siteUrl(),
  output: "static",
  trailingSlash: "never",
  build: { format: "file", inlineStylesheets: "always" },
  integrations: [sitemap({ serialize: withLastmod }), headers()],
  // Also in public/_redirects, where Cloudflare Pages answers them with a real 301.
  redirects: { "/docs": "/docs/quick-start", "/changelog": "/docs/changelog" },
  markdown: {
    shikiConfig: { theme: "css-variables", wrap: false },
  },
});
