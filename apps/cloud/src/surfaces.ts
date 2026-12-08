// Surfaces across repositories (ADR 0037): each repository's base-branch surface, the org's index of who builds and
// who imports each package, and the consumers a producing repository's changes would reach. Surfaces match only when
// both are hashed (with the org's key) or both are plain.
import type { ConsumerUse, RepoConsumers, RepoSurface } from "@lanekeeper/protocol";
import type { Db } from "./db.ts";

interface Stored {
  base_commit: string;
  base_committed_at: string;
  hashed: number;
  json: string;
}

const packagesOf = (s: Pick<RepoSurface, "produces" | "consumes">) => ({
  produced: [...new Set(s.produces.map((p) => p.name))],
  consumed: [...new Set(s.consumes.map((u) => u.package))],
});

/**
 * Keeps the upload when its base commit is at least as new as the stored one (the same commit again is a no-op), and
 * rebuilds the repository's rows in the org index. Returns whether it was stored and the repositories whose consumers
 * may have changed (producers of what it imports, before or after, and itself).
 */
export async function storeSurface(
  db: Db,
  repo: { id: string; org_id: string },
  s: RepoSurface,
): Promise<{ stored: boolean; affected: string[] }> {
  const old = await db.first<Stored>(
    "SELECT base_commit, base_committed_at, hashed, json FROM repo_surfaces WHERE repo_id = ?",
    repo.id,
  );
  if (old && (old.base_committed_at > s.baseCommittedAt || old.base_commit === s.baseCommit))
    return { stored: false, affected: [] };
  const hashed = s.hashed ? 1 : 0;
  const now = packagesOf(s);
  // Producers of what it imported before this upload (its index rows are about to be replaced).
  const before = await producersOfImports(db, repo.id);
  await db.batch([
    {
      sql: `INSERT INTO repo_surfaces (repo_id, org_id, base_commit, base_committed_at, hashed, json, uploaded_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (repo_id) DO UPDATE SET base_commit = excluded.base_commit,
              base_committed_at = excluded.base_committed_at, hashed = excluded.hashed, json = excluded.json,
              uploaded_at = excluded.uploaded_at`,
      params: [
        repo.id,
        repo.org_id,
        s.baseCommit,
        s.baseCommittedAt,
        hashed,
        JSON.stringify(s),
        new Date().toISOString(),
      ],
    },
    { sql: "DELETE FROM org_producers WHERE repo_id = ?", params: [repo.id] },
    { sql: "DELETE FROM org_consumers WHERE repo_id = ?", params: [repo.id] },
    ...indexRows("org_producers", now.produced, repo, hashed),
    ...indexRows("org_consumers", now.consumed, repo, hashed),
  ]);
  const after = await producersOfImports(db, repo.id);
  return { stored: true, affected: [...new Set([repo.id, ...before, ...after])] };
}

/**
 * Index rows as multi-row INSERTs of 25 (100 bound parameters, D1's limit per statement), so a large upload stays a
 * handful of statements against the Workers per-request query limit.
 */
function indexRows(
  table: "org_producers" | "org_consumers",
  packages: string[],
  repo: { id: string; org_id: string },
  hashed: number,
): { sql: string; params: unknown[] }[] {
  const out: { sql: string; params: unknown[] }[] = [];
  for (let i = 0; i < packages.length; i += 25) {
    const chunk = packages.slice(i, i + 25);
    out.push({
      sql: `INSERT INTO ${table} (org_id, package, hashed, repo_id) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}`,
      params: chunk.flatMap((p) => [repo.org_id, p, hashed, repo.id]),
    });
  }
  return out;
}

/** Other repositories of the org that build a package `repoId` imports (same hashed mode), from the index. */
async function producersOfImports(db: Db, repoId: string): Promise<string[]> {
  const rows = await db.all<{ repo_id: string }>(
    `SELECT DISTINCT p.repo_id FROM org_consumers c
     JOIN org_producers p ON p.org_id = c.org_id AND p.package = c.package AND p.hashed = c.hashed
     WHERE c.repo_id = ? AND p.repo_id != ?`,
    repoId,
    repoId,
  );
  return rows.map((r) => r.repo_id);
}

/** The org's other repositories that import packages `repoId` builds, with their uses of those packages only. */
export async function repoConsumers(db: Db, repoId: string): Promise<RepoConsumers> {
  if (!(await db.first("SELECT 1 FROM repo_surfaces WHERE repo_id = ?", repoId))) return { consumers: [] };
  const produced = (
    await db.all<{ package: string }>("SELECT package FROM org_producers WHERE repo_id = ?", repoId)
  ).map((r) => r.package);
  if (!produced.length) return { consumers: [] };
  const rows = await db.all<{
    repo_id: string;
    display_name: string;
    base_committed_at: string;
    json: string;
  }>(
    `SELECT DISTINCT s.repo_id, r.display_name, s.base_committed_at, s.json
     FROM org_producers p
     JOIN org_consumers c ON c.org_id = p.org_id AND c.package = p.package AND c.hashed = p.hashed
     JOIN repo_surfaces s ON s.repo_id = c.repo_id JOIN repos r ON r.id = c.repo_id
     WHERE p.repo_id = ? AND c.repo_id != ?`,
    repoId,
    repoId,
  );
  const wanted = new Set(produced);
  return {
    consumers: rows.map((r) => ({
      repoId: r.repo_id,
      displayName: r.display_name,
      baseCommittedAt: r.base_committed_at,
      uses: (JSON.parse(r.json) as { consumes: ConsumerUse[] }).consumes.filter((u) => wanted.has(u.package)),
    })),
  };
}
