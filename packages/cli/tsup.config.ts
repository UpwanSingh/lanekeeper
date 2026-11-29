import { defineConfig } from "tsup";

const shared = {
  format: "esm" as const,
  platform: "node" as const,
  target: "node22",
  bundle: true,
  noExternal: [/.*/],
  minify: false,
  sourcemap: false,
  dts: false,
  banner: {
    js: 'import { createRequire as __lkCreateRequire } from "node:module"; const require = __lkCreateRequire(import.meta.url);',
  },
};

export default defineConfig([
  // The CLI: workspace packages and npm deps inlined, split so rarely used parts (Tier-2 parsing) load lazily.
  { ...shared, entry: { bin: "src/bin.ts", index: "src/index.ts" }, splitting: true, clean: false },
  // `lanekeeper hook …` runs on every agent tool call: a separate, tree-shaken bundle with only the IPC
  // client, so it never parses the CLI, the engine or full zod.
  { ...shared, entry: { hook: "src/hook.ts" }, splitting: false, clean: false, minify: true },
]);
