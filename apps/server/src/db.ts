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

export async function openServerDb(path: string): Promise<{ db: Database; close(): void }> {
  const raw = openDb(path);
  for (const sql of await loadMigrations()) raw.exec(sql);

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

async function loadMigrations(): Promise<string[]> {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  // Read the same files the cloud ships, so the two hosts never drift.
  const cloudMigrations = fileURLToPath(new URL("../../cloud/migrations/", import.meta.url));
  return readdirSync(cloudMigrations)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => readFileSync(join(cloudMigrations, f), "utf8"));
}
