// Minimal synchronous SQLite adapter: node:sqlite on Node, bun:sqlite inside a Bun-compiled binary (ADR 0002).
import { createRequire } from "node:module";

export type Param = string | number | bigint | null | Uint8Array;
export type Row = Record<string, unknown>;

export interface Db {
  exec(sql: string): void;
  run(sql: string, params?: readonly Param[]): { changes: number };
  get<T = Row>(sql: string, params?: readonly Param[]): T | undefined;
  all<T = Row>(sql: string, params?: readonly Param[]): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
}

interface Statement {
  run(...params: Param[]): { changes: number | bigint };
  get(...params: Param[]): unknown;
  all(...params: Param[]): unknown[];
}

interface Driver {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

const require = createRequire(import.meta.url);

function openDriver(path: string): Driver {
  if ((globalThis as { Bun?: unknown }).Bun) {
    const { Database } = require("bun:sqlite") as {
      Database: new (path: string) => Driver & { query: (sql: string) => Statement };
    };
    const db = new Database(path);
    return { exec: (sql) => db.exec(sql), prepare: (sql) => db.query(sql), close: () => db.close() };
  }
  const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Driver };
  return new DatabaseSync(path);
}

export function openDb(path: string): Db {
  const driver = openDriver(path);
  const statements = new Map<string, Statement>();
  const prepare = (sql: string) => {
    let st = statements.get(sql);
    if (!st) {
      st = driver.prepare(sql);
      statements.set(sql, st);
    }
    return st;
  };
  let depth = 0;
  return {
    exec: (sql) => driver.exec(sql),
    run: (sql, params = []) => ({ changes: Number(prepare(sql).run(...params).changes) }),
    get: <T>(sql: string, params: readonly Param[] = []) =>
      (prepare(sql).get(...params) ?? undefined) as T | undefined,
    all: <T>(sql: string, params: readonly Param[] = []) => prepare(sql).all(...params) as T[],
    transaction<T>(fn: () => T): T {
      if (depth > 0) return fn();
      depth++;
      driver.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        driver.exec("COMMIT");
        return result;
      } catch (err) {
        driver.exec("ROLLBACK");
        throw err;
      } finally {
        depth--;
      }
    },
    close: () => driver.close(),
  };
}
