// /llms.txt (llmstxt.org): the site's pages with their descriptions, for agents and language models that read
// documentation. Built from the same front matter as the pages, so it can't drift from them.
import { getCollection } from "astro:content";
import type { APIRoute } from "astro";
import { DOCS_NAV } from "../data/docs-nav.ts";
import { GENERATED_DOCS } from "../data/generated-docs.ts";
import { SITE } from "../data/site.ts";
import cli from "../generated/cli.json";

export const GET: APIRoute = async ({ site }) => {
  const docs = await getCollection("docs");
  const mirrored = new Set(docs.map((d) => d.id));
  const meta: Record<string, { title: string; description: string }> = {
    ...Object.fromEntries(docs.map((d) => [d.id, d.data])),
    ...GENERATED_DOCS,
  };
  const posts = (await getCollection("blog")).sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
  const link = (path: string, title: string, description: string) =>
    `- [${title}](${new URL(path, site)}): ${description}`;
  const lines = [
    `# ${SITE.name}`,
    "",
    `> ${SITE.tagline} It detects when parallel AI coding agents' changes collide, warns them before they write breaking code, and checks their pull requests together in CI. The analysis runs on your machine; source code never leaves it.`,
    "",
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
    "## Docs",
    "",
    ...DOCS_NAV.flatMap((group) =>
      group.items.map((slug) =>
        link(
          mirrored.has(slug) ? `/docs/${slug}.md` : `/docs/${slug}`,
          meta[slug]?.title ?? slug,
          meta[slug]?.description ?? "",
        ),
      ),
    ),
    "",
    "## Blog",
    "",
    ...posts.map((p) => link(`/blog/${p.id}.md`, p.data.title, p.data.description)),
    "",
    "## Optional",
    "",
    link("/pricing.md", "Pricing", "Free on your own machine; Team and Enterprise plans."),
    link(
      "/llms-full.txt",
      "Everything in one file",
      "Every docs page, the pricing and every post as Markdown.",
    ),
    link("/security", "Security", "How to report a vulnerability."),
    link("/privacy", "Privacy policy", "What is collected and what never is."),
    link("/refunds", "Refund policy", "Cancelling a paid plan and getting a refund."),
    "",
  ];
  return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
