# Lanekeeper — Design System (website + dashboard)

Every UI surface (marketing site, docs, dashboard, OG images, CLI colors) follows this file. Use the
**frontend-design** skill together with this document; where they disagree, this document wins.

## 1. Concept: "road markings"

Lanekeeper keeps agents in their lanes. The visual language is borrowed from **roads and highway signage**:
asphalt, concrete, painted lane markings, and signal colors that *mean something*. It should feel like a
precise piece of infrastructure, not a "magical AI" product.

Words for the feel: **calm, exact, engineered, legible, physical, trustworthy.**

## 2. Hard bans (any of these = redo the screen)

- Purple, violet, indigo, magenta, or neon of any color. No "AI glow".
- Gradients (backgrounds, text, buttons, borders). Flat color only.
- Glassmorphism, blur panels, glowing shadows, floating blurred blobs, starfields, particle backgrounds.
- Bento grids of identical rounded cards with an icon + title + two lines.
- Emoji as icons; generic decorative icon sets sprinkled for decoration.
- Fake "Trusted by" logo walls, fake testimonials, fake metrics.
- Inter, Roboto, Arial, or system-ui as the brand font.
- Centered-everything hero with a gradient headline and two pill buttons.
- `rounded-2xl` on everything; pill-shaped everything.
- Stock 3D illustrations, AI-generated imagery, isometric clip art.
- Dark-mode-only marketing site.

## 3. Color

Flat, physical colors. Signal colors are **semantic only** — never decorative.

| Token | Hex | Use |
|---|---|---|
| `--concrete` | `#EDEAE3` | Page background (light) |
| `--paper` | `#F7F5F0` | Raised surfaces, cards, code-free panels (light) |
| `--asphalt` | `#1B1C1E` | Primary text (light); dark surfaces, code blocks |
| `--asphalt-2` | `#2A2C2F` | Dark raised surfaces |
| `--graphite` | `#5B5E63` | Secondary text |
| `--line` | `#CFCAC0` | Borders, rules, table lines (light) |
| `--line-dark` | `#3A3C40` | Borders on dark |
| `--marking` | `#F2B705` | **The only accent.** Lane-marking yellow: primary button fill, focus rings, hero lane dashes, highlights. Text on it is always `--asphalt`. Never yellow text on light backgrounds. |
| `--signal-red` | `#C62D1F` | High-severity clash, destructive actions, ❌ verdict |
| `--signal-amber` | `#D98E04` | Warn-severity clash, attention |
| `--signal-green` | `#1F6E43` | Safe / merged / ✅ verdict |
| `--sign-blue` | `#1D4E89` | Info severity only (rare) |

Dark theme (dashboard default follows OS; website default light with toggle):
background `#141517`, surface `#1E1F22`, text `#ECEAE4`, secondary `#A3A39E`, borders `--line-dark`;
`--marking` unchanged; signal colors lightened ~8% for contrast.

All text/background pairs must pass WCAG 2.2 AA (4.5:1 body, 3:1 large text and UI components). Verify with a
script in CI (compute contrast from tokens).

## 4. Typography

- **Overpass** (Google Fonts, SIL OFL) — derived from Highway Gothic, the US road-sign typeface. Brand font
  for headings and UI. Weights 400, 600, 800.
- **Overpass Mono** — code, CLI output, numbers in tables, labels like `R2 SIGNATURE_BREAK`.
- Self-host the font files (no Google Fonts requests); `font-display: swap`; subset to Latin.

Scale (rem, 16px base, fluid with `clamp`):
| Role | Size | Weight | Tracking | Line height |
|---|---|---|---|---|
| Display (hero) | clamp(2.75, 6vw, 5.5) | 800 | -0.02em | 1.02 |
| H1 | clamp(2.25, 4vw, 3.25) | 800 | -0.015em | 1.08 |
| H2 | 1.75 | 700 | -0.01em | 1.15 |
| H3 | 1.25 | 600 | 0 | 1.3 |
| Body | 1.0625 | 400 | 0 | 1.6 |
| Small / UI | 0.875 | 600 | 0.01em | 1.4 |
| Label (caps) | 0.75 mono | 600 | 0.08em uppercase | 1.2 |

Numbers in tables/metrics: Overpass Mono, `font-variant-numeric: tabular-nums`.

## 5. Layout & shape

- 12-column grid, max content width 1200px, gutters 24px; **left-aligned** headlines and text by default.
- Spacing scale (px): 4, 8, 12, 16, 24, 32, 48, 64, 96, 128. Sections separated by 96–128px and a full-width
  1px `--line` rule or a **lane divider** (a dashed `--marking` line, 24px dash / 16px gap, 3px thick) — use
  the lane divider at most twice per page.
- Corner radius: **2px** (sign plates), 0 for tables and code blocks, 999px only for status dots.
- Borders do the structuring; shadows are not used (except a single 1px offset "plate" shadow on the primary
  button: `0 1px 0 var(--asphalt)`).
- Generous negative space; one idea per section.

## 6. Components

- **Primary button:** `--marking` fill, `--asphalt` text, 2px radius, 600 weight, 44px min height, 1px plate shadow;
  hover darkens fill 6%; focus = 2px `--asphalt` outline offset 2px.
- **Secondary button:** transparent, 1.5px `--asphalt` border.
- **Link:** `--asphalt` text, 1px underline offset 3px; hover underline `--marking` 2px.
- **Install command block:** `--asphalt` background, Overpass Mono, yellow `$` prompt, copy button that says
  "Copied" (no toast).
- **Code blocks:** `--asphalt` background, syntax theme built from tokens only (strings `--marking`, keywords
  `#ECEAE4` bold, comments `--graphite`, removed lines red tint, added lines green tint).
- **Severity badge:** square-cornered tag, mono caps label, colored left bar 3px (red/amber/blue), neutral fill.
- **Verdict line** (CI, dashboard): ✅ / ⚠️ / ❌ rendered as custom 16px signal shapes (circle green, triangle amber,
  octagon red), not emoji, in UI. (The GitHub PR comment may use emoji since it's GitHub-rendered.)
- **Tables:** full-width, 1px row lines, no zebra, sticky header, mono numbers right-aligned.
- **Empty states:** a single plain sentence + the exact command to run in an install-command block.
- **Icons:** minimal; if needed, custom 1.5px-stroke icons shaped like road signs (diamond = warning,
  octagon = stop, circle = info). No generic icon pack as decoration.

## 7. Signature visuals

### Hero: "Lanes" (website)
A top-down road drawn in SVG, full content width, ~320px tall:
- 3–4 horizontal lanes on `--asphalt`, separated by `--marking` dashed lane lines that scroll slowly left
  (CSS transform animation, 20s loop).
- Each lane carries a moving plate (a rectangle, mono label) like `claude · moscow · auth.ts`,
  `cursor · berlin · app.ts`, `codex · lima · db/`.
- Sequence (8s, loops): plate B starts drifting toward plate A's lane → lane line between them turns
  `--signal-amber` → a `--signal-red` connector appears with label `R2 SIGNATURE_BREAK · login()` →
  plate B eases back into its lane → connector turns `--signal-green`, label `resolved before merge`.
- Below the road, the headline: **"Your agents write correct code. Together, they break it."**
  Sub: "Lanekeeper keeps every AI coding agent in its lane — it warns them before they collide and checks
  their work together before it merges."
- `prefers-reduced-motion`: render the final frame statically.
- Built as an Astro island with zero dependencies (vanilla TS + SVG), < 8 KB gz.

### Dashboard: live repo view
Same metaphor, dense and functional: each lane is a horizontal track row; agent sessions are plates on it;
claims are hatched segments (diagonal `--marking` hatch at 20% opacity) labeled with intent; clashes are vertical
connectors between rows colored by severity; clicking opens a right-side detail panel. Dark theme by default
when OS is dark.

### OG images
Asphalt background, one lane-marking dash line, page title in Overpass 800 `#ECEAE4`, small mono label
`lanekeeper.dev` bottom-left. Generated at build (satori).

## 8. Motion

- Purposeful only: hero sequence, live dashboard updates (new clash connector draws in 200ms), copy feedback.
- Durations 120–240ms, easing `cubic-bezier(0.2, 0, 0, 1)`. No parallax, no scroll-jacking, no entrance
  animations on every section.
- Respect `prefers-reduced-motion` everywhere.

## 9. Voice & copy

- Plain, specific, technical. Short sentences. Show real code (`login(user)` → `login(user, opts)`).
- Say what it does and what it doesn't ("Your code never leaves your machine. We sync names and hashes, not code.").
- No hype words: revolutionary, seamless, supercharge, unleash, magic, 10x, game-changer.
- Headline formula: concrete problem or outcome, not adjectives.

## 10. Accessibility & performance

- WCAG 2.2 AA; axe clean in CI; full keyboard navigation; visible focus (yellow ring on dark, asphalt ring on light).
- Semantic HTML; skip link; `lang` attribute; alt text for diagrams; hero has an accessible text description.
- Lighthouse ≥ 95 on all categories; LCP < 1.5s on 4G; CLS < 0.02; home page JS < 60 KB gz; fonts preloaded.

## 11. Design review checklist (run before finishing any UI milestone)

- [ ] No banned items from §2 anywhere (search CSS for `gradient`, `blur(`, `backdrop-filter`, purple/indigo hexes).
- [ ] Only tokens from §3 used; signal colors only for meaning.
- [ ] Overpass/Overpass Mono self-hosted; no other font families.
- [ ] Left-aligned layout; one idea per section; max 2 lane dividers per page.
- [ ] Every interactive element has hover, focus, active, disabled states.
- [ ] Empty, loading, error states exist and are designed.
- [ ] Reduced-motion verified; contrast script passes; axe passes; Lighthouse ≥ 95.
- [ ] Screenshots of every page at 375px, 768px, 1280px, 1920px saved to `apps/web/screenshots/` and reviewed.
- [ ] Copy reviewed against §9.
