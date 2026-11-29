// Puts runtime assets next to a bundle: tree-sitter's own wasm (in wasm/), grammar wasms and tags queries. Every asset
// sits in a subdirectory: a Bun-compiled binary embeds top-level files under a literal "./" it can't read back.
// Usage: node copy-assets.ts [distDir] (default: the CLI's dist/).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
mkdirSync(join(dist, "wasm"), { recursive: true });
copyFileSync(
  join(dirname(require.resolve("web-tree-sitter")), "web-tree-sitter.wasm"),
  join(dist, "wasm", "web-tree-sitter.wasm"),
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
// npm shows the package's README: the repository's own, copied at build so the two never drift. The package also
// ships the Apache-2.0 text from the root LICENSE (everything it bundles is open). Both files are generated and
// ignored by git.
if (!process.argv[2]) {
  copyFileSync(join(pkg, "..", "..", "README.md"), join(pkg, "README.md"));
  writeFileSync(join(pkg, "LICENSE"), apacheText());
}

/** The Apache-2.0 part of the root LICENSE: what follows the `---` line under the note on proprietary directories. */
export function apacheText(): string {
  const text = readFileSync(join(pkg, "..", "..", "LICENSE"), "utf8");
  const cut = text.indexOf("\n---\n");
  if (cut < 0 || !text.includes("Version 2.0, January 2004"))
    throw new Error("the root LICENSE has no Apache text");
  return text.slice(cut + 5).replace(/^\n+/, "");
}
console.log(`assets copied to ${dist}`);
