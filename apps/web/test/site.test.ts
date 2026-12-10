import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ogSlug } from "../scripts/og.ts";
import { DOCS_NAV } from "../src/data/docs-nav.ts";
import { RULES } from "../src/data/rules.ts";

describe("website data", () => {
  it("names OG images after their routes", () => {
    expect(ogSlug("/")).toBe("index");
    expect(ogSlug("/docs/quick-start")).toBe("docs-quick-start");
    expect(ogSlug("/docs/quick-start.html")).toBe("docs-quick-start");
    expect(ogSlug("/pricing/")).toBe("pricing");
  });

  it("documents every rule exactly once", () => {
    expect(RULES.map((r) => r.id).sort()).toEqual([
      "R1",
      "R10",
      "R11",
      "R2",
      "R3",
      "R4",
      "R5",
      "R6",
      "R7",
      "R8",
      "R9",
    ]);
  });

  it("has a page for every docs menu entry", () => {
    const md = readdirSync(fileURLToPath(new URL("../src/content/docs", import.meta.url))).map((f) =>
      f.replace(/\.md$/, ""),
    );
    // Pages built from code and data (cli, config, rules, triage), not Markdown; [slug] renders the Markdown ones.
    const built = readdirSync(fileURLToPath(new URL("../src/pages/docs", import.meta.url)))
      .filter((f) => f.endsWith(".astro") && !f.startsWith("["))
      .map((f) => f.replace(/\.astro$/, ""));
    for (const slug of DOCS_NAV.flatMap((g) => g.items)) expect([...md, ...built], slug).toContain(slug);
  });
});
