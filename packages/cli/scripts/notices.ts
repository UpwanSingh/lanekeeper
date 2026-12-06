// Third-party notices for an open bundle (the CLI or the Action): every npm package it can inline, and the grammar
// wasms it ships, each with its license text. MIT, ISC, BSD and Apache-2.0 ask for their notices to travel with
// copies, and the bundles inline that code (the hook bundle is minified, which drops license comments).
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export interface NoticeEntry {
  name: string;
  version: string;
  license: string;
  /** The package's license (and notice) files, or null when it ships none. */
  text: string | null;
}

interface Manifest {
  name: string;
  version: string;
  license?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const read = (dir: string): Manifest =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** Node's lookup: `node_modules/<name>` in `from` or any parent (pnpm links resolve to the real directory). */
export function findPackage(from: string, name: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) return dirname(realpathSync(candidate));
    if (dirname(dir) === dir) return null;
  }
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.-]|$)/i;

/** The license and notice files in `dir`, joined; null when there are none. */
export function licenseText(dir: string): string | null {
  const files = readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f))
    .sort();
  return files.length ? files.map((f) => readFileSync(join(dir, f), "utf8").trim()).join("\n\n") : null;
}

/**
 * The third-party packages reachable from `ownerDir`'s package.json: its dependencies and devDependencies (a bundle
 * inlines them; `@types/*` excluded), through the workspace's own `@lanekeeper/*` packages, and on through each
 * package's dependencies. A superset of what the bundler keeps, which is the safe side for attribution.
 */
export function bundledPackages(ownerDir: string): NoticeEntry[] {
  const found = new Map<string, NoticeEntry>();
  const visited = new Set<string>();
  const visit = (dir: string, names: string[]) => {
    for (const name of names) {
      if (name.startsWith("@types/")) continue;
      const pkgDir = findPackage(dir, name);
      if (!pkgDir) {
        // Not installed means not bundled either (an optional or platform-specific dependency).
        console.warn(`notices: ${name} is not installed under ${dir}; skipped`);
        continue;
      }
      if (visited.has(pkgDir)) continue;
      visited.add(pkgDir);
      const m = read(pkgDir);
      if (!m.name.startsWith("@lanekeeper/"))
        found.set(`${m.name}@${m.version}`, {
          name: m.name,
          version: m.version,
          license: m.license ?? "UNKNOWN",
          text: licenseText(pkgDir),
        });
      visit(pkgDir, Object.keys(m.dependencies ?? {}));
    }
  };
  const owner = read(ownerDir);
  visit(ownerDir, [...Object.keys(owner.dependencies ?? {}), ...Object.keys(owner.devDependencies ?? {})]);
  return [...found.values()];
}

/** THIRD-PARTY-NOTICES.md: the entries sorted by name, each with its license text (or where to find it). */
export function noticesMarkdown(entries: NoticeEntry[]): string {
  const sorted = [...entries].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  const parts = [
    "# Third-party notices",
    "",
    "Lanekeeper is licensed under the Apache License, Version 2.0. This bundle includes the open-source software",
    "below, each under its own license, reproduced here as its authors ask.",
  ];
  for (const e of sorted) {
    parts.push("", `## ${e.name} ${e.version} (${e.license})`, "");
    parts.push(
      e.text ??
        `The package ships no license file; its license is ${e.license}: https://www.npmjs.com/package/${e.name}/v/${e.version}`,
    );
  }
  return `${parts.join("\n")}\n`;
}
