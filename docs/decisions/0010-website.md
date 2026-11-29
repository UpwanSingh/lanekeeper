# 0010 — Website and docs

- Status: accepted
- Date: 2026-11-25
- Milestone: M9

## Context

PLAN.md §28 and DESIGN.md. A static marketing site and docs at lanekeeper.dev, deployed to Cloudflare Pages
(deployment is a human step, SETUP.md). Astro 7.4 (installed package's content-collection API read: `glob` loader,
`getCollection`, `render`; `astro preview` now runs as a background server with `astro preview stop`).

## Decision

- `apps/web`: Astro, static output, file-format URLs (`/docs/quick-start`), sitemap integration, a
  `/docs` → `/docs/quick-start` redirect. Docs and blog are Markdown content collections.
- **Generated, never hand-copied** (`scripts/generate.ts`, before every build and typecheck):
  - the CLI reference from the CLI's own `COMMANDS`;
  - the config reference and `public/schema/config.json` from the zod `LanekeeperConfigSchema` (field
    descriptions now live in the schema via `.describe()`; generation fails if a field has none);
  - the home page's `login()` clash message by running the real engine on a fixture repo and formatting it with
    the hooks' `clashMessage` — the site shows exactly what an agent sees;
  - scenario counts from `bench/scenarios`;
  - OG images per page with satori + resvg (DESIGN.md §7).
- Hero: pure SVG + CSS keyframes, no client JavaScript at all (DESIGN.md allowed an 8 KB island). The resting
  styles are the final frame, so `prefers-reduced-motion` shows it statically. Client JS on the site: the theme
  toggle and the copy button, both inline and under 1 KB.
- Fonts: Overpass and Overpass Mono from @fontsource (OFL), Latin subsets, self-hosted, two weights preloaded.
- Two deviations from DESIGN.md tokens, both for WCAG AA (§10 requires it): code comments use `#A3A39E`
  (`--graphite` is 2.6:1 on asphalt), and the light theme's warn color is `#B67703` (`--signal-amber` is 2.5:1 on
  concrete/paper; dark already lightens signals by DESIGN.md).
- Checks (`pnpm --filter web …`, and a CI job): `contrast` (every token pair, WCAG AA, values read from
  global.css), `audit` (axe WCAG 2.2 AA on every page in both themes, internal links, no external requests,
  screenshots at 375/768/1280/1920), `lighthouse` (≥ 95 in all categories, mobile and desktop, 5 pages).
- Team and Enterprise docs pages describe planned behavior and are labeled "in development" until M10–M13 ship
  them.

## Consequences

- Verified locally: Lighthouse 100/100/100/100 on all 5 pages, mobile and desktop; axe clean on 26 pages × 2
  themes; contrast script passes; screenshots reviewed at all four widths.
- Not done: Cloudflare Pages deployment and the domain (human, SETUP.md); the 30-second demo video (the slot
  renders when `PUBLIC_DEMO_VIDEO_URL` is set); legal review of the privacy policy and terms; changelog from
  changesets (there are no releases yet; the changelog is hand-written until M14).
