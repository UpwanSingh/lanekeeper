import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8")) as Record<string, unknown>;

// scripts/release/sync-versions.ts writes these after `changeset version`; a release that skipped it would ship a
// plugin or an MCP Registry entry pointing at the previous version.
describe("release manifests", () => {
  it("carry the CLI's version", () => {
    const marketplace = read(".claude-plugin/marketplace.json") as {
      plugins: { name: string; version: string }[];
    };
    const server = read("server.json") as {
      version: string;
      packages: { identifier: string; version: string }[];
    };
    expect(read("plugin/.claude-plugin/plugin.json").version).toBe(pkg.version);
    expect(marketplace.plugins.find((p) => p.name === "lanekeeper")?.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(server.packages.find((p) => p.identifier === "lanekeeper")?.version).toBe(pkg.version);
  });

  it("name the MCP Registry entry the npm package claims, within the registry's limits", () => {
    const server = read("server.json") as { name: string; description: string };
    // The registry checks the published package.json's mcpName against server.json's name.
    expect(server.name).toBe(pkg.mcpName);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});
