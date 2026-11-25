// Puts runtime assets next to a bundle: tree-sitter's own wasm, grammar wasms and tags queries.
// Usage: node copy-assets.ts [distDir] (default: the CLI's dist/).
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS } from "../../analysis/src/parse/lang/registry.ts";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const analysis = join(pkg, "..", "analysis");
const require = createRequire(join(analysis, "package.json"));
const dist = process.argv[2] ? resolve(process.argv[2]) : join(pkg, "dist");
mkdirSync(join(dist, "grammars"), { recursive: true });
mkdirSync(join(dist, "queries"), { recursive: true });
copyFileSync(
  join(dirname(require.resolve("web-tree-sitter")), "web-tree-sitter.wasm"),
  join(dist, "web-tree-sitter.wasm"),
);
for (const f of readdirSync(join(analysis, "src", "parse", "queries")))
  copyFileSync(join(analysis, "src", "parse", "queries", f), join(dist, "queries", f));
for (const spec of Object.values(LANGS)) {
  const vendored = join(analysis, "grammars", spec.grammar.file);
  copyFileSync(
    existsSync(vendored) ? vendored : require.resolve(`${spec.grammar.pkg}/${spec.grammar.file}`),
    join(dist, "grammars", spec.grammar.file),
  );
}
console.log(`assets copied to ${dist}`);
