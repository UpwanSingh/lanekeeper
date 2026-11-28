import { getCollection } from "astro:content";
import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { SITE } from "../../data/site.ts";

export const GET: APIRoute = async ({ site }) => {
  const posts = (await getCollection("blog")).sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
  return rss({
    title: `${SITE.name} blog`,
    description:
      "Notes from the people building Lanekeeper: parallel coding agents, merges, and keeping them in their lanes.",
    site: site ?? SITE.url,
    items: posts.map((p) => ({
      title: p.data.title,
      description: p.data.description,
      pubDate: p.data.date,
      link: `/blog/${p.id}`,
    })),
    customData: "<language>en</language>",
    // The site has no trailing slashes (astro.config.mjs); the feed's links must match the canonical URLs.
    trailingSlash: false,
  });
};
