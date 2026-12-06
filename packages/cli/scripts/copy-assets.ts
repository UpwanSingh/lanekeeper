// Puts runtime assets next to a bundle: tree-sitter's own wasm (in wasm/), grammar wasms and tags queries. Every asset
// sits in a subdirectory: a Bun-compiled binary embeds top-level files under a literal "./" it can't read back.
// It also writes THIRD-PARTY-NOTICES.md for everything the bundle inlines or ships (notices.ts).
// Usage: node copy-assets.ts [distDir] (default: the CLI's dist/).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANGS } from "../../analysis/src/parse/lang/registry.ts";
import { bundledPackages, findPackage, licenseText, type NoticeEntry, noticesMarkdown } from "./notices.ts";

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
// Grammars built here from a package's source (ADR 0004), with the license file that came with that source.
const VENDORED: Record<string, { version: string; license: string }> = {
  "tree-sitter-swift": { version: "0.7.1", license: "MIT" },
};
const grammars = new Map<string, NoticeEntry>();
for (const spec of Object.values(LANGS)) {
  const vendored = join(analysis, "grammars", spec.grammar.file);
  copyFileSync(
    existsSync(vendored) ? vendored : require.resolve(`${spec.grammar.pkg}/${spec.grammar.file}`),
    join(dist, "grammars", spec.grammar.file),
  );
  const v = VENDORED[spec.grammar.pkg];
  if (existsSync(vendored) && v) {
    const text = readFileSync(join(analysis, "grammars", `${spec.grammar.pkg}.LICENSE`), "utf8").trim();
    grammars.set(spec.grammar.pkg, { name: spec.grammar.pkg, ...v, text });
  } else {
    const dir = findPackage(analysis, spec.grammar.pkg);
    if (!dir) throw new Error(`notices: grammar package ${spec.grammar.pkg} is not installed`);
    const m = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      version: string;
      license?: string;
    };
    grammars.set(spec.grammar.pkg, {
      name: spec.grammar.pkg,
      version: m.version,
      license: m.license ?? "UNKNOWN",
      text: licenseText(dir),
    });
  }
}
// The package that owns this dist (the CLI, or the Action when a dist directory is given).
const notices = [...bundledPackages(dirname(dist)), ...grammars.values()];
writeFileSync(join(dist, "THIRD-PARTY-NOTICES.md"), noticesMarkdown(notices));
/** The NOTICE for open bundles (the repository's own NOTICE also names its proprietary directories). */
export const PACKAGE_NOTICE =
  "Lanekeeper\nCopyright 2026 Upwan Singh\n\nLicensed under the Apache License, Version 2.0 (see LICENSE).\nThe third-party software it bundles, and their licenses: dist/THIRD-PARTY-NOTICES.md.\n";

// npm shows the package's README: the repository's own, copied at build so the two never drift. The package also
// ships the Apache-2.0 LICENSE (everything it bundles is open) and a NOTICE. All three are generated, ignored by git.
if (!process.argv[2]) {
  copyFileSync(join(pkg, "..", "..", "README.md"), join(pkg, "README.md"));
  copyFileSync(join(pkg, "..", "..", "LICENSE"), join(pkg, "LICENSE"));
  writeFileSync(join(pkg, "NOTICE"), PACKAGE_NOTICE);
}

console.log(`assets and notices for ${notices.length} third-party packages written to ${dist}`);
