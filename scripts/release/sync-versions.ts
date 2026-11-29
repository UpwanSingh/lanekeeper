// Copies the CLI's version (which Changesets bumps) into the manifests Changesets doesn't know about: the Claude
// Code plugin and its marketplace entry, and the MCP Registry's server.json (whose npm package version must be
// the published one). Runs after `changeset version` (`pnpm release:version`); packages/cli/test/manifests.test.ts
// fails when they drift.
//
//   node scripts/release/sync-versions.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8")) as Record<string, unknown>;
const write = (path: string, data: unknown) =>
  writeFileSync(join(root, path), `${JSON.stringify(data, null, 2)}\n`);

const { version } = read("packages/cli/package.json") as { version: string };

const plugin = read("plugin/.claude-plugin/plugin.json");
write("plugin/.claude-plugin/plugin.json", { ...plugin, version });

const marketplace = read(".claude-plugin/marketplace.json") as { plugins: Record<string, unknown>[] };
write(".claude-plugin/marketplace.json", {
  ...marketplace,
  plugins: marketplace.plugins.map((p) => (p.name === "lanekeeper" ? { ...p, version } : p)),
});

const server = read("server.json") as { packages: Record<string, unknown>[] };
write("server.json", {
  ...server,
  version,
  packages: server.packages.map((p) => (p.identifier === "lanekeeper" ? { ...p, version } : p)),
});

console.log(`plugin, marketplace and server.json at ${version}`);
