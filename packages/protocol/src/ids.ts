import { hex16, sha256Hex } from "./hash.js";

/**
 * Normalize a git remote URL so that every spelling of the same repository maps to one string:
 * `host[:port]/owner/repo` — lowercase, no scheme, no credentials, no `.git`, no trailing slash.
 */
export function normalizeRemoteUrl(remote: string): string {
  let s = remote.trim();
  // scp-like syntax: user@host:path
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(s);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = `${scp[1]}/${scp[2]}`;
  } else {
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    s = s.replace(/^[^@/]+@/, "");
  }
  s = s
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  s = s.replace(/\/{2,}/g, "/");
  return s.toLowerCase();
}

/** RepoId for a repo with a remote: sha256 of the normalized remote URL. */
export function repoIdFromRemote(remote: string): string {
  return sha256Hex(normalizeRemoteUrl(remote));
}

/** RepoId for a repo without a usable remote: `local:` + sha256 of the git common dir path. */
export function repoIdFromCommonDir(commonDir: string): string {
  return `local:${sha256Hex(commonDir.replace(/\\/g, "/").replace(/\/+$/, ""))}`;
}

/** LaneId: sha256(repoId + worktree path + branch) truncated to 16 hex. */
export function laneId(repoId: string, worktreePath: string, branch: string | null): string {
  return hex16(`${repoId}\n${worktreePath.replace(/\\/g, "/")}\n${branch ?? "<detached>"}`);
}

/** SymbolId: `${lang}:${relPath}#${qualifiedName}`. Paths always use forward slashes. */
export function symbolId(lang: string, relPath: string, qualifiedName: string): string {
  return `${lang}:${relPath.replace(/\\/g, "/")}#${qualifiedName}`;
}

/** Deterministic clash id: hash of (rule, sorted lanes, sorted symbols). Order-independent. */
export function clashId(
  rule: string,
  lanes: readonly [string, string] | readonly string[],
  symbols: readonly string[],
): string {
  const l = [...lanes].sort();
  const s = [...symbols].sort();
  return hex16(`${rule}|${l.join(",")}|${s.join(",")}`);
}
