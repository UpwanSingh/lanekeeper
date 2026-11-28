// The site's public origin, in one place for the build scripts (astro.config.mjs, OG images, the schema's $id,
// the audit). Pages served under Astro read it as `Astro.site` / `import.meta.env.SITE`. Until the project has a
// domain it lives on Cloudflare Pages' free address; set SITE_URL to move it (SETUP.md).
export const DEFAULT_SITE_URL = "https://getlanekeeper.pages.dev";

export function siteUrl(): string {
  return (process.env.SITE_URL ?? DEFAULT_SITE_URL).replace(/\/+$/, "");
}

export function siteHost(): string {
  return new URL(siteUrl()).host;
}
