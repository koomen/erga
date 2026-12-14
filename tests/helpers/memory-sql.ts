// In-memory SQLite for the tests: a database with the migrations D1 gets, for the tests that need the server's tables,
// and the stand-in for a Durable Object's SQLite, for the tests of an object's own tables.

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import type { Param, Sql } from "../../server/directory/index.ts";

const MIGRATIONS = new URL("../../server/migrations/", import.meta.url).pathname;

/** The most bytes of a LIKE or GLOB pattern that D1 takes (its SQLITE_LIMIT_LIKE_PATTERN_LENGTH); SQLite's own is 50,000. */
export const D1_LIKE_MAX = 50;

/**
 * Refuses what D1 refuses and bun's SQLite takes: a LIKE or GLOB pattern over D1_LIKE_MAX bytes (a 500 on Cloudflare),
 * and a value that is undefined (bun stores it as NULL).
 */
function asD1(q: string, params: Param[]) {
  if (params.some((p) => p === undefined)) throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined': ${q}`);
  for (const m of q.matchAll(/\b(?:LIKE|GLOB)\s+(?:\?(\d+)|'((?:[^']|'')*)')/gi)) {
    const pattern = m[1] != null ? params[Number(m[1]) - 1] : m[2]!.replace(/''/g, "'");
    if (typeof pattern == "string" && new TextEncoder().encode(pattern).length > D1_LIKE_MAX)
      throw new Error("D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR");
  }
  if (/\b(?:LIKE|GLOB)\s+\?(?!\d)/i.test(q)) throw new Error(`memory-sql: name a LIKE's parameter by its number (?N): ${q}`);
}

/** A fresh in-memory database, its tables made by server/migrations/; `db` for raw reads. */
export function memory(): Sql & { db: Database } {
  const db = new Database(":memory:", { strict: true });
  db.exec("PRAGMA foreign_keys = ON");
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(MIGRATIONS + name, "utf8"));
  }
  const bind = (q: string, params: Param[]) => (asD1(q, params), params as (string | number | null)[]);
  return {
    db,
    all: async <T>(q: string, ...params: Param[]) => db.query(q).all(...bind(q, params)) as T[],
    run: async (q, ...params) => {
      db.query(q).run(...bind(q, params));
    },
    batch: async (statements) => {
      db.transaction(() => {
        for (const [q, ...params] of statements) db.query(q).run(...bind(q, params));
      })();
    },
  };
}

/** A stand-in for a Durable Object's SQLite (`exec` and `transaction`), empty: the object's code makes its tables. */
export function objectSql() {
  const db = new Database(":memory:", { strict: true });
  return {
    exec: <T>(q: string, ...p: (string | number | null | ArrayBuffer)[]) =>
      db.query(q).all(...p.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))) as T[],
    transaction: <T>(f: () => T) => db.transaction(f)(),
  };
}
