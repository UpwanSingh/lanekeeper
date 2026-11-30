// A D1-compatible wrapper over node:sqlite so the cloud code (which calls `d1(c.env.DB)` on every route) runs
// unchanged on the self-hosted server (PLAN.md §27). All the cloud ever touches is `prepare → bind → first/all/run`
// and `batch`; that's what we present. The underlying driver is the synchronous one `@lanekeeper/store` already
// uses (ADR 0002), so no native build is needed.
import type { Database } from "@lanekeeper/cloud/auth";
import { openDb } from "@lanekeeper/store/sqlite";

type Param = string | number | bigint | null | Uint8Array;

/** Boolean → 0/1 so SQLite stores booleans the same way D1 does. */
const coerce = (params: unknown[]): Param[] =>
  params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : (p as Param)));

/** Marks the error a full seat count raises; the shared routes answer it with 403 `seat_limit`. */
export const SEAT_LIMIT_MESSAGE = "lanekeeper_seat_limit";

/**
 * Opens the server's database. With `seatLimit` (the license's seats), a trigger on this connection refuses to add
 * a person to an organization once that many distinct people belong to one, whichever route adds them (creating an
 * org, accepting an invite, SSO, SCIM). People already in an org are never refused; removing a member frees a seat.
 */
export async function openServerDb(
  path: string,
  opts: { seatLimit?: number | undefined } = {},
): Promise<{ db: Database; close(): void }> {
  const raw = openDb(path);
  // Each migration runs once, recorded like wrangler records D1's: a restart must not re-create the tables.
  raw.exec(
    "CREATE TABLE IF NOT EXISTS lanekeeper_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const applied = new Set(
    raw.all<{ name: string }>("SELECT name FROM lanekeeper_migrations").map((r) => r.name),
  );
  for (const m of await loadMigrations()) {
    if (applied.has(m.name)) continue;
    raw.transaction(() => {
      raw.exec(m.sql);
      raw.run("INSERT INTO lanekeeper_migrations (name, applied_at) VALUES (?, ?)", [
        m.name,
        new Date().toISOString(),
      ]);
    });
  }

  if (opts.seatLimit !== undefined) {
    if (!Number.isInteger(opts.seatLimit) || opts.seatLimit < 1)
      throw new Error(`invalid seat limit ${opts.seatLimit}`);
    // TEMP: lives on this connection only, so the shared schema and migrations stay the same as the cloud's.
    raw.exec(
      `CREATE TEMP TRIGGER seat_limit BEFORE INSERT ON memberships
         WHEN NEW.user_id NOT IN (SELECT user_id FROM memberships)
          AND (SELECT count(DISTINCT user_id) FROM memberships) >= ${opts.seatLimit}
         BEGIN SELECT RAISE(ABORT, '${SEAT_LIMIT_MESSAGE}'); END`,
    );
  }

  /** A prepared+bound statement; `batch` reads `_exec` to run it inside one transaction. */
  interface Prepared {
    _exec(): void;
    first<T = unknown>(): Promise<T | null>;
    all<T = unknown>(): Promise<{ results: T[] }>;
    run(): Promise<{ meta: { changes: number } }>;
  }
  const prepared = (sql: string, params: Param[]): Prepared => ({
    _exec: () => void raw.run(sql, params),
    first: async <T = unknown>() => (raw.get(sql, params) ?? null) as T | null,
    all: async <T = unknown>() => ({ results: raw.all(sql, params) as T[] }),
    run: async () => ({ meta: { changes: raw.run(sql, params).changes } }),
  });

  const db: Database = {
    prepare(sql) {
      return { bind: (...params) => prepared(sql, coerce(params)) };
    },
    async batch(statements) {
      // D1's `batch` runs the prepared statements in one transaction. The cloud adapter only inspects
      // `.meta.changes` on individual runs, so we execute each statement inside a single transaction here.
      raw.transaction(() => {
        for (const s of statements as Prepared[]) s._exec();
      });
      return [];
    },
  };
  return { db, close: () => raw.close() };
}

async function loadMigrations(): Promise<{ name: string; sql: string }[]> {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  // Read the same files the cloud ships, so the two hosts never drift.
  const cloudMigrations = fileURLToPath(new URL("../../cloud/migrations/", import.meta.url));
  return readdirSync(cloudMigrations)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(cloudMigrations, name), "utf8") }));
}
