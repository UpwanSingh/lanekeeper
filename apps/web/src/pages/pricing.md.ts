// /pricing.md: plans and prices as text, for agents comparing tools (src/data/markdown.ts).
import type { APIRoute } from "astro";
import { pricingMarkdown } from "../data/markdown.ts";

export const GET: APIRoute = ({ site }) =>
  new Response(pricingMarkdown(site!), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
