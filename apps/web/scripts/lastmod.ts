// Sitemap <lastmod> from git (ADR 0023): the date of the last commit that touched the page's source. Search
// engines use lastmod only when it is consistently accurate, so a page whose source can't be found, or a
// checkout without history, gets none rather than a guess.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The source file behind a built page's path. */
export function sourceOf(pathname: string): string | undefined {
  const p = pathname.replace(/\/+$/, "") || "/";
  const candidates =
    p === "/"
      ? ["src/pages/index.astro"]
      : p.startsWith("/docs/")
        ? [`src/content/docs/${p.slice(6)}.md`, `src/pages/docs/${p.slice(6)}.astro`]
        : p.startsWith("/blog/")
          ? [`src/content/blog/${p.slice(6)}.md`]
          : [`src/pages${p}.astro`, `src/pages${p}/index.astro`];
  return candidates.find((f) => existsSync(`${root}${f}`));
}

/** ISO date of the last commit touching `file`, or undefined without git history. */
export function lastCommitDate(file: string): string | undefined {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%cI", "--", file], {
      cwd: root,
      encoding: "utf8",
    });
    return out.trim() || undefined;
  } catch (err) {
    console.warn(`sitemap: no git date for ${file} (${String(err)})`);
    return undefined;
  }
}

/** For @astrojs/sitemap's `serialize`: adds lastmod when the page's source has a commit date. */
export function withLastmod<T extends { url: string; lastmod?: string | undefined }>(item: T): T {
  const file = sourceOf(new URL(item.url).pathname);
  const date = file && lastCommitDate(file);
  return date ? { ...item, lastmod: date } : item;
}
