import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", "git/index": "src/git/index.ts", "parse/index": "src/parse/index.ts" },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
});
