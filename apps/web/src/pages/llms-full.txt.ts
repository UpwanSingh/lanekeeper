// /llms-full.txt (llmstxt.org companion): every docs page, the pricing and every post as Markdown in one file, so
// an agent gets the whole site in one request. Same sources as the pages and their .md mirrors.
import { getCollection } from "astro:content";
import type { APIRoute } from "astro";
import { DOCS_NAV } from "../data/docs-nav.ts";
import { entryMarkdown, pricingMarkdown } from "../data/markdown.ts";
import { SITE } from "../data/site.ts";

export const GET: APIRoute = async ({ site }) => {
  const docs = new Map((await getCollection("docs")).map((d) => [d.id, d]));
  const order = DOCS_NAV.flatMap((g) => g.items).filter((slug) => docs.has(slug));
  const posts = (await getCollection("blog")).sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
  const parts = [
    `# ${SITE.name}\n\n> ${SITE.tagline} Index: ${new URL("/llms.txt", site)}\n`,
    ...order.map((slug) => entryMarkdown(docs.get(slug)!, site!)),
    pricingMarkdown(site!),
    ...posts.map((p) => entryMarkdown(p, site!)),
  ];
  return new Response(parts.join("\n---\n\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
