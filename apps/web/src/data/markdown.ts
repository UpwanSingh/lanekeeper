// Markdown mirrors of the pages agents read most (docs, blog posts, pricing), for AI agents and language models
// that fetch plain text (llmstxt.org; ADR 0023). Built from the same content and data as the HTML pages, so they
// can't drift from them. Each HTML page links its mirror with <link rel="alternate" type="text/markdown">.
import type { CollectionEntry } from "astro:content";
import { ACTIVE_DEVELOPER, PLANS } from "./plans.ts";

/** A docs page or blog post as Markdown: its title, its description as the lead, then the source body. */
export function entryMarkdown(entry: CollectionEntry<"docs"> | CollectionEntry<"blog">, site: URL): string {
  const lines = [`# ${entry.data.title}`, "", `> ${entry.data.description}`, ""];
  if ("date" in entry.data) lines.push(`Published ${entry.data.date.toISOString().slice(0, 10)}.`, "");
  if ("availability" in entry.data && entry.data.availability)
    lines.push(`Availability: ${entry.data.availability}.`, "");
  return `${lines.join("\n")}\n${absoluteLinks(entry.body ?? "", site).trim()}\n`;
}

/** The pricing page as Markdown: every plan's price, billing unit and what it includes, as text. */
export function pricingMarkdown(site: URL): string {
  const lines = ["# Lanekeeper pricing", ""];
  for (const p of PLANS) {
    lines.push(`## ${p.name}`, "", `- Price: ${p.price} ${p.per}${p.annual ? ` (${p.annual})` : ""}`);
    lines.push(`- ${p.summary}`, "- Includes:", ...p.includes.map((i) => `  - ${i}`));
    lines.push(`- ${p.cta.label}: ${new URL(p.cta.href, site)}`, "");
  }
  lines.push("## Active developer", "", ACTIVE_DEVELOPER, "");
  return `${lines.join("\n")}`;
}

/** Root-relative Markdown links made absolute, so a mirror read on its own still points at the right pages. */
function absoluteLinks(md: string, site: URL): string {
  return md.replace(/\]\((\/[^)\s]*)\)/g, (_, path: string) => `](${new URL(path, site)})`);
}
