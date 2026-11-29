# 0020 — Website: search metadata, structured data and security headers

- Status: accepted
- Date: 2026-11-28
- Milestone: follow-up to M9 (website) and M14

## Context

The site (Astro, static, Cloudflare Pages) already had titles, descriptions, canonicals, Open Graph images, a
sitemap and robots.txt, and scored 100 in Lighthouse's SEO category. It had no structured data, no security
headers, several descriptions too short to fill a search result, the same changelog at two URLs, and nothing that
tells an agent or a feed reader where the content is. This ADR records what was added and the sources checked.

Sources (retrieved 2026-11-28): Google Search Central pages for structured data (software-app, article,
breadcrumb, faqpage, the documentation changelog) and canonicalization (consolidate-duplicate-urls); Cloudflare
Pages `_headers` and `_redirects` documentation. Two open-source SEO skills were installed under `.claude/skills`
as checklists (`seo-audit` from coreyhaines31/marketingskills, `seo-technical` from AgriciDaniel/claude-seo; both
MIT, 60k and 33k stars, updated this week); their guidance was checked against those Google pages before use.

## Decision

- **Structured data, only where Google documents a type and the page has the facts.** `Organization`, `WebSite`
  and `SoftwareApplication` on the home page; `BlogPosting` (author as `Organization`, ISO 8601 date) on posts;
  `BreadcrumbList` on docs and posts. Emitted as JSON-LD in the static HTML, built in `src/data/site.ts` from the
  same front matter and generated data the pages use. **Left out:** `FAQPage`, because Google stopped showing FAQ
  rich results in May 2026 and removed the documentation; `aggregateRating`/`review` on the application, which
  Google requires for a software rich result, because there are no reviews to cite (the markup stays valid without
  them, there just is no rich result); `TechArticle` on docs, which Google's Article feature doesn't list.
- **Descriptions and titles.** Every indexable page's description is 70–160 characters and unique, written from
  what the page covers. The home page's title names the product (`Lanekeeper: keep every AI coding agent in its
  lane`); the hero headline is unchanged. The 404 page is `noindex`.
- **One changelog URL.** `/changelog` duplicated `/docs/changelog`; Google's guidance for a duplicate that can be
  retired is a redirect, so `/changelog` is a 301 to `/docs/changelog` (in `public/_redirects` for Pages and in
  `astro.config.mjs` for `astro preview`), and the footer links the docs page.
- **Open Graph and Twitter.** `og:type` is `article` on posts with `article:published_time`; `og:locale`,
  `og:image:alt`, `twitter:title`, `twitter:description` and `twitter:image` are set on every page.
- **Feeds for readers and agents.** `/blog/rss.xml` (`@astrojs/rss`, linked from every page's head) and
  `/llms.txt` (llmstxt.org: the docs in sidebar order with their descriptions, the posts, and the pricing,
  security and privacy pages), both built from the content collections.
- **Security headers from the build.** `scripts/headers.ts` is an Astro integration that, after the build,
  hashes every inline executable `<script>` in the output and writes `dist/_headers` for Cloudflare Pages:
  a Content-Security-Policy with `default-src 'none'`, `script-src 'self'` plus those hashes (PLAN.md §29: no
  inline scripts except hashed), `style-src 'self' 'unsafe-inline'` because the build inlines stylesheets,
  `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`; HSTS for a year with `includeSubDomains`
  (api. and app. are HTTPS too; no `preload`, which is a one-way registration for someone to decide); `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, a minimal `Permissions-Policy`,
  `Cross-Origin-Opener-Policy: same-origin`; immutable caching for `/_astro/*`; a text content type for
  `/install`. The audit fails if any inline script's hash is missing from the CSP, so a new inline script can't
  ship unhashed.
- **The audit enforces it.** `scripts/audit.ts` (run in CI) now also checks, on the built HTML: one `h1`, a
  unique title ≤ 70 characters, a unique 70–160 character description, a canonical equal to the sitemap URL,
  JSON-LD that parses with `@context` and `@type`, and the `_headers` rules above.

## Security review of the site (this change)

Static HTML with no forms, cookies, sessions, uploads, redirects from input, or server code: injection, CSRF,
access control, SSRF and path traversal don't apply. Astro escapes interpolated values and the source uses no
`set:html` except for the JSON-LD data blocks, whose content is `JSON.stringify` output with `<` escaped. The one
`curl | sh` artifact (`/install`) downloads from GitHub Releases and verifies the release's `SHA256SUMS` before
running anything. The theme is remembered in `localStorage` only. `pnpm audit --prod` reports no known
vulnerabilities; `pnpm audit` reports one moderate advisory in `fflate`, a build-time dependency of the OG-image
renderer that is not served. The missing piece was the response headers, now generated per build.

## Consequences

- The footer, docs and plugin marketplace link to `github.com/lanekeeper/lanekeeper`, which doesn't exist until
  the organization is created (SETUP.md). Until then those are dead links for visitors and crawlers.
- Rich results aren't claimed: no FAQ markup, no application rating. Search Console can only be checked once the
  domain is live.
- `style-src 'unsafe-inline'` is the one relaxation in the CSP; hashing every inlined stylesheet would mean a
  hash per page and a longer header. CSS injection would still need a way to inject markup, which the static site
  doesn't offer.
- Not run: Lighthouse and the audit against the deployed site (nothing is deployed), and Google's Rich Results
  Test, which needs a public URL.
