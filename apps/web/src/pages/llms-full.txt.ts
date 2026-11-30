// /llms-full.txt (llmstxt.org companion): every docs page, the pricing and every post as Markdown in one file, so
// an agent gets the whole site in one request. Same sources as the pages and their .md mirrors.
import { getCollection } from "astro:content";
import type { APIRoute } from "astro";
import { DOCS_NAV } from "../data/docs-nav.ts";
import { entryMarkdown, pricingMarkdown } from "../data/markdown.ts";
import { SITE } from "../data/site.ts";
import cli from "../generated/cli.json";

function keyFacts(): string {
  return [
    "## Key facts",
    "",
    "- Lanekeeper is a developer tool that detects when parallel AI coding agents' changes collide, before they merge.",
    "- It solves the problem of agents breaking each other's code: two agents each pass their own tests, git merges them without a conflict, and main is broken.",
    "- Detection is deterministic: ten rules compare lanes using parsed code structure, not a language model. The same changes always produce the same clashes.",
    "- Source code never leaves the developer's machine. Team sync sends only symbol names, file paths and clash metadata.",
    "- Languages analyzed in depth: TypeScript, JavaScript and Python (imports, arity, re-exports). By name: Go, Rust, Java, Kotlin, Swift, Ruby, C#, PHP.",
    "- Agents supported: Claude Code (hooks and plugin), Cursor (hooks and MCP), Codex (hooks, MCP and AGENTS.md), GitHub Actions (CI).",
    "- Claude Code plugin: `/plugin install lanekeeper --marketplace UpwanSingh/lanekeeper`. MCP server: `lanekeeper mcp`, listed in the MCP Registry as `io.github.UpwanSingh/lanekeeper`.",
    "- Price: free for everything on one machine. Team sync (cross-machine) is the Team plan, $24 per active developer per month, with a 14-day free trial.",
    `- Install: \`npm i -g lanekeeper && lk init\` (requires Node 22.13+, git 2.38+). Version ${cli.version}.`,
    "- License: open core. The CLI, daemon, hooks, MCP server and GitHub Action are Apache-2.0; the team service (hosted service, dashboard, self-hosted server) is proprietary.",
    `- Repository: ${SITE.repo}`,
    `- Website: ${SITE.url}`,
    "",
  ].join("\n");
}

export const GET: APIRoute = async ({ site }) => {
  const docs = new Map((await getCollection("docs")).map((d) => [d.id, d]));
  const order = DOCS_NAV.flatMap((g) => g.items).filter((slug) => docs.has(slug));
  const posts = (await getCollection("blog")).sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
  const parts = [
    `# ${SITE.name}\n\n> ${SITE.tagline} Index: ${new URL("/llms.txt", site)}\n\n${keyFacts()}`,
    ...order.map((slug) => entryMarkdown(docs.get(slug)!, site!)),
    pricingMarkdown(site!),
    ...posts.map((p) => entryMarkdown(p, site!)),
  ];
  return new Response(parts.join("\n---\n\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
