// Third-party notices for the open bundles: every npm package the CLI can inline is listed with its license text.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledPackages, noticesMarkdown } from "../scripts/notices.ts";

const cli = join(import.meta.dirname, "..");

describe("third-party notices", () => {
  it("lists what the CLI inlines, through the workspace packages, each with its license text", () => {
    const entries = bundledPackages(cli);
    const names = entries.map((e) => e.name);
    for (const name of ["zod", "yaml", "diff", "smol-toml", "web-tree-sitter", "@modelcontextprotocol/sdk"])
      expect(names).toContain(name);
    // A dependency of a dependency is bundled too.
    expect(names).toContain("ajv");
    expect(names.some((n) => n.startsWith("@lanekeeper/") || n.startsWith("@types/"))).toBe(false);
    for (const e of entries) {
      expect(e.license, e.name).not.toBe("UNKNOWN");
      expect(e.text, e.name).toMatch(/\S/);
    }
  });

  it("writes one section per package, sorted, and says where to look when a package ships no license file", () => {
    const md = noticesMarkdown([
      { name: "zeta", version: "1.0.0", license: "MIT", text: "MIT License\n\nCopyright (c) Z" },
      { name: "alpha", version: "2.0.0", license: "ISC", text: null },
    ]);
    expect(md.indexOf("## alpha 2.0.0 (ISC)")).toBeLessThan(md.indexOf("## zeta 1.0.0 (MIT)"));
    expect(md).toContain("Copyright (c) Z");
    expect(md).toContain("its license is ISC: https://www.npmjs.com/package/alpha/v/2.0.0");
  });
});
