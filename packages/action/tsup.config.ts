import { defineConfig } from "tsup";

// One self-contained file for the Actions runtime: workspace packages and npm deps inlined.
export default defineConfig({
  entry: { index: "src/main.ts" },
  format: "esm",
  platform: "node",
  target: "node22",
  bundle: true,
  noExternal: [/.*/],
  splitting: false,
  clean: false,
  banner: {
    js: 'import { createRequire as __lkCreateRequire } from "node:module"; const require = __lkCreateRequire(import.meta.url);',
  },
});
