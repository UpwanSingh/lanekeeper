// The site's public origin, in one place for the build scripts (astro.config.mjs, OG images, the schema's $id,
// the audit). Pages served under Astro read it as `Astro.site` / `import.meta.env.SITE`. It is served from the Cloudflare Pages
// project `getlanekeeper` with the custom domain lanekeeper.dev (SETUP.md); set SITE_URL to build for another origin.
export const DEFAULT_SITE_URL = "https://lanekeeper.dev";

export function siteUrl(): string {
  return (process.env.SITE_URL ?? DEFAULT_SITE_URL).replace(/\/+$/, "");
}

export function siteHost(): string {
  return new URL(siteUrl()).host;
}
