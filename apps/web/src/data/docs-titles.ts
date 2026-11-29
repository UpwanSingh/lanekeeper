import { getCollection } from "astro:content";
import { GENERATED_DOCS } from "./generated-docs.ts";

export { GENERATED_DOCS };

export async function docTitles(): Promise<Record<string, string>> {
  const docs = await getCollection("docs");
  return {
    ...Object.fromEntries(docs.map((d) => [d.id, d.data.title])),
    ...Object.fromEntries(Object.entries(GENERATED_DOCS).map(([slug, d]) => [slug, d.title])),
  };
}
