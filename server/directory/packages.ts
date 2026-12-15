// The packages of Typst's registry that the instance keeps (server/migrations/0020_packages.sql, 0021_packages_at.sql): for each, the blob
// that is its archive. The server fetches one the first time a paper names it and writes its row here
// (server/pages/packages.ts); a package never changes, so a row is written one time.

import type { Sql } from "./model.ts";

export class Packages {
  constructor(private sql: Sql) {}

  /** The archive of the package `spec` ("preview/cetz-0.3.1") as a blob, or null: the instance has not kept it. */
  async find(spec: string): Promise<{ hash: string; size: number } | null> {
    const [row] = await this.sql.all<{ hash: string; size: number }>("SELECT hash, size FROM packages WHERE spec = ?1", spec);
    return row ? { hash: row.hash, size: Number(row.size) } : null;
  }

  /** How many packages the instance fetched after the time `at`. */
  async since(at: number): Promise<number> {
    const [{ n }] = await this.sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM packages WHERE at > ?1", at);
    return Number(n);
  }

  /** The package `spec` is kept: its archive is the blob `hash`, of `size` bytes, fetched at the time `at`. */
  keep(spec: string, hash: string, size: number, at: number): Promise<void> {
    return this.sql.run("INSERT OR REPLACE INTO packages (spec, hash, size, at) VALUES (?1, ?2, ?3, ?4)", spec, hash, size, at);
  }
}
