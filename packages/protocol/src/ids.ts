import { hex16, sha256Hex } from "./hash.ts";

/** Normalizes a git remote URL so ssh/https/trailing-slash/.git variants of one repo compare equal. */
export function normalizeRemote(url: string): string {
  let u = url.trim().toLowerCase();
  const scp = /^([^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(u);
  if (scp) u = `${scp[2]}/${scp[3]}`;
  else u = u.replace(/^[a-z+]+:\/\//, "").replace(/^[^@/]+@/, "");
  // Trailing slashes, then one trailing ".git", by hand: a regex like /(\.git)?\/*$/ is quadratic on runs of slashes.
  let end = u.length;
  while (end > 0 && u.charCodeAt(end - 1) === 47) end--;
  if (u.endsWith(".git", end)) end -= 4;
  return u.slice(0, end);
}

export function repoIdFromRemote(url: string): string {
  return sha256Hex(normalizeRemote(url));
}

export function repoIdFromCommonDir(commonDir: string): string {
  return `local:${sha256Hex(commonDir)}`;
}

export function laneIdFor(repoId: string, worktreePath: string, branch: string | null): string {
  return hex16(`${repoId}\0${worktreePath}\0${branch ?? "(detached)"}`);
}

/**
 * `lang:path#qualifiedName`. `%` and `#` in the path are percent-encoded so the first `#` always separates
 * path from name; the name keeps any `#` it has (JS private members such as `Foo.#bar`).
 */
export function symbolIdOf(lang: string, relPath: string, qualifiedName: string): string {
  return `${lang}:${relPath.replaceAll("%", "%25").replaceAll("#", "%23")}#${qualifiedName}`;
}

/** Splits a symbol id into its parts; returns null for ids that don't follow `lang:path#name`. */
export function parseSymbolId(id: string): { lang: string; file: string; qualifiedName: string } | null {
  const colon = id.indexOf(":");
  const hash = id.indexOf("#", colon + 1);
  if (colon <= 0 || hash < 0) return null;
  const file = id
    .slice(colon + 1, hash)
    .replaceAll("%23", "#")
    .replaceAll("%25", "%");
  return { lang: id.slice(0, colon), file, qualifiedName: id.slice(hash + 1) };
}

/** True when `name` is the symbol's name or one of its enclosing names (`login` matches `Auth.login`). */
export function symbolNamed(id: string, name: string): boolean {
  return parseSymbolId(id)?.qualifiedName.split(".").includes(name) ?? false;
}

/** A claim target as people write it: the glob, or the symbol id. */
export function claimTargetText(
  target: { type: "path"; glob: string } | { type: "symbol"; symbolId: string },
): string {
  return target.type === "path" ? target.glob : target.symbolId;
}

/** Deterministic clash id: the same rule over the same lanes and symbols always yields the same id. */
export function clashId(rule: string, lanes: readonly string[], symbols: readonly string[]): string {
  const key = [rule, [...lanes].sort().join(","), [...symbols].sort().join(",")].join("|");
  return hex16(key);
}
