# 0023 — Website: readable by AI agents and language models

- Status: accepted
- Date: 2026-11-28
- Milestone: follow-up to ADR 0020 (search) and ADR 0022 (launch on Pages)

## Context

Agents and AI answer engines read sites differently from search crawlers: most don't run JavaScript, many ask for
Markdown, and they find discovery files through links rather than guessed paths. The site already served its
content in static HTML, allowed every crawler in robots.txt, and had `/llms.txt`. This ADR records the rest.

Sources (2026-11-28): the `ai-seo` and `schema` skills from coreyhaines31/marketingskills (MIT, ~63k stars; the
same repository as the `seo-audit` skill from ADR 0020), whose agent-readiness reference follows the AgentReady
spec; llmstxt.org; Lighthouse 13.6's Agentic Browsing category (`agentic-browsing-config.js`); Google's statement
that AI features need no special markup or files (so nothing here is for Google, and nothing here harms it).

## Decision

- **Markdown mirrors** of every docs page (`/docs/<page>.md`), every post (`/blog/<post>.md`) and the pricing
  (`/pricing.md`), built from the same content and plan data as the HTML (`src/data/markdown.ts`), with
  root-relative links made absolute. Each HTML page links its mirror with `<link rel="alternate"
  type="text/markdown">`. Mirrors are served as `text/markdown` with `X-Robots-Tag: noindex`, so search engines
  keep the HTML page as the one to index. Pricing is plain text, so agents comparing tools read the real prices.
- **`/llms-full.txt`**: every docs page, the pricing and every post in one file. `/llms.txt` now points at the
  mirrors and at `llms-full.txt`, and the footer links `/llms.txt` (agents reach discovery files through links).
- **robots.txt stays one wildcard allow.** No named AI groups: an allowlist would silently exclude agent search
  APIs, and a named group replaces the wildcard for that bot. Cloudflare's "Block AI bots", managed robots.txt and
  Bot Fight Mode must stay off for the website (SETUP.md); a bot challenge blocks agents whatever robots.txt says.
- **Sitemap `<lastmod>` from git**: the date of the last commit touching each page's source; none when it can't be
  found (search engines use lastmod only when it is consistently accurate).
- **Agentic Browsing is gated**: `pnpm --filter web run lighthouse` also runs Lighthouse's Agentic Browsing
  category on the five landing pages and fails unless every applicable audit passes (agent accessibility tree,
  llms.txt). WebMCP and agent resource discovery are not applicable (the site has no forms or agent APIs).
- **Left out**: an AI catalog (`/.well-known/ai-catalog.json`) and Markdown content negotiation (the spec is
  emerging and Pages serves static files; the Link-tag mirrors cover the same need); FAQ blocks (they would need
  new claims written by the owner, not generated).
