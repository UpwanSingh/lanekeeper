// /docs/<page>.md: the docs page as Markdown (src/data/markdown.ts).
import { getCollection } from "astro:content";
import type { APIRoute, GetStaticPaths } from "astro";
import { entryMarkdown } from "../../data/markdown.ts";

export const getStaticPaths = (async () =>
  (await getCollection("docs")).map((entry) => ({
    params: { slug: entry.id },
    props: { entry },
  }))) satisfies GetStaticPaths;

export const GET: APIRoute = ({ props, site }) =>
  new Response(entryMarkdown(props.entry, site!), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
