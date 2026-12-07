// OG images per page (DESIGN.md §7): asphalt, one lane-marking dash line, the page title in Overpass 800,
// the site's host in mono bottom-left. Rendered at build with satori (SVG) and resvg (PNG).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import { GENERATED_DOCS } from "../src/data/generated-docs.ts";
import { siteHost } from "./site-url.ts";

/** Static pages; docs and blog titles come from their front matter. */
export const PAGE_TITLES: Record<string, string> = {
  index: "Your agents write correct code. Together, they break it.",
  pricing: "Pricing",
  privacy: "Privacy policy",
  terms: "Terms of service",
  refunds: "Refund policy",
  security: "Security",
  blog: "Blog",
  "404": "Page not found",
};

/** File name (without .png) of a route's OG image: "/docs/quick-start" → "docs-quick-start", "/" → "index". */
export function ogSlug(pathname: string): string {
  const clean = pathname.replace(/^\/+|\/+$/g, "").replace(/\.html$/, "");
  return clean ? clean.replaceAll("/", "-") : "index";
}

function frontmatterTitles(dir: string, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const title = /^title:\s*["']?(.+?)["']?\s*$/m.exec(readFileSync(join(dir, file), "utf8"))?.[1];
    if (title) out[`${prefix}-${file.slice(0, -3)}`] = title;
  }
  return out;
}

type Node = { type: string; props: Record<string, unknown> & { children?: Node | Node[] | string } };
const el = (type: string, style: Record<string, unknown>, children?: Node | Node[] | string): Node => ({
  type,
  props: { style, ...(children === undefined ? {} : { children }) },
});

export async function renderOgImages(root: string): Promise<void> {
  const require = createRequire(join(root, "package.json"));
  const font = (pkg: string, file: string) => readFileSync(require.resolve(`${pkg}/files/${file}`));
  const fonts = [
    {
      name: "Overpass",
      data: font("@fontsource/overpass", "overpass-latin-800-normal.woff"),
      weight: 800 as const,
    },
    {
      name: "Overpass Mono",
      data: font("@fontsource/overpass-mono", "overpass-mono-latin-400-normal.woff"),
      weight: 400 as const,
    },
  ];
  const titles = {
    ...PAGE_TITLES,
    ...frontmatterTitles(join(root, "src/content/docs"), "docs"),
    ...Object.fromEntries(Object.entries(GENERATED_DOCS).map(([slug, d]) => [`docs-${slug}`, d.title])),
    ...frontmatterTitles(join(root, "src/content/blog"), "blog"),
  };
  const dir = join(root, "public/og");
  mkdirSync(dir, { recursive: true });
  for (const [slug, title] of Object.entries(titles)) {
    const svg = await satori(
      // satori accepts this plain element tree; its React type is only for JSX authoring.
      el(
        "div",
        {
          width: 1200,
          height: 630,
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "72px 80px",
          background: "#1B1C1E",
        },
        [
          el("div", { display: "flex", width: 1040, height: 6 }, [
            ...Array.from({ length: 26 }, () =>
              el("div", { width: 24, height: 6, marginRight: 16, background: "#F2B705" }),
            ),
          ]),
          el(
            "div",
            {
              display: "flex",
              fontFamily: "Overpass",
              fontWeight: 800,
              fontSize: title.length > 40 ? 64 : 80,
              lineHeight: 1.05,
              letterSpacing: "-0.02em",
              color: "#ECEAE4",
              maxWidth: 1000,
            },
            title,
          ),
          el(
            "div",
            { display: "flex", fontFamily: "Overpass Mono", fontSize: 26, color: "#A3A39E" },
            siteHost(),
          ),
        ],
      ) as unknown as Parameters<typeof satori>[0],
      { width: 1200, height: 630, fonts },
    );
    writeFileSync(join(dir, `${slug}.png`), new Resvg(svg).render().asPng());
  }
}
