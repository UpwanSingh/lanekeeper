// Copies tags queries and grammar wasm files next to the bundle (dist/queries, dist/grammars) so the
// published package and the compiled binary don't depend on the grammar npm packages at runtime.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS } from "../src/parse/lang/registry.ts";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const queriesOut = join(pkg, "dist", "queries");
const grammarsOut = join(pkg, "dist", "grammars");
mkdirSync(queriesOut, { recursive: true });
mkdirSync(grammarsOut, { recursive: true });

for (const f of readdirSync(join(pkg, "src", "parse", "queries"))) {
  copyFileSync(join(pkg, "src", "parse", "queries", f), join(queriesOut, f));
}
for (const spec of Object.values(LANGS)) {
  const vendored = join(pkg, "grammars", spec.grammar.file);
  const source = existsSync(vendored)
    ? vendored
    : require.resolve(`${spec.grammar.pkg}/${spec.grammar.file}`);
  copyFileSync(source, join(grammarsOut, spec.grammar.file));
}
console.log(`copied queries and ${Object.keys(LANGS).length} grammars to dist/`);
