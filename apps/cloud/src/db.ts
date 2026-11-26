// The cloud's relational storage behind one small interface, so the Cloudflare host (D1) and the self-hosted
// Node host (SQLite) run the same queries (PLAN.md §27: storage adapters behind interfaces).

export interface Db {
  first<T>(sql: string, ...params: unknown[]): Promise<T | null>;
  all<T>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  /** Runs the statements in one transaction. */
  batch(statements: { sql: string; params: unknown[] }[]): Promise<void>;
}

/** D1 binding → Db. */
export function d1(db: import("./auth.ts").Database): Db {
  const bind = (sql: string, params: unknown[]) => db.prepare(sql).bind(...params);
  return {
    first: (sql, ...params) => bind(sql, params).first(),
    all: async (sql, ...params) => (await bind(sql, params).all()).results as never[],
    run: async (sql, ...params) => ({ changes: (await bind(sql, params).run()).meta.changes ?? 0 }),
    batch: async (statements) => {
      if (statements.length) await db.batch(statements.map((s) => bind(s.sql, s.params)));
    },
  };
}
