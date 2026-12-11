// The editor's files of the releases of the last day, in the instance's database (`release_files`,
// server/migrations/0014_release_files.sql), put there by each deploy before the Worker that names them: while a release
// rolls out, two versions answer at once, and each answers a file of the other's from there (server/pages/assets.ts,
// serveAsset). Cloudflare's static files are each version's own: the old version had no file of the new one's (Pete's,
// 2026-12-11: a page of the new release named chunk-76kp15ar.js, and the old version, still answering, had none), and
// the new one has none of the old one's (a page open from before imports a chunk it didn't need yet).
//
// Both deploys use it: from a machine (cloudflare.ts, through D1's API) and the deployer on Cloudflare (worker.ts,
// through its binding). Nothing here imports Effect or another file of Erga's: the deployer's Worker holds this file.

import type { D1 } from "./d1-binding";

/** How long a release's files stay after the last deploy that had them. */
export const KEEP_MS = 24 * 3600_000;

/** Larger files are left out (a shared part's: content-addressed, it seldom changes). Under D1's 2 MB row as base64. */
const MAX_BYTES = 1_000_000;

/** Whether `path` is one of the release's files that the database keeps: the editor's own, named by its hash. */
export const isKept = (path: string) => path.startsWith("/_erga/") && !path.startsWith("/_erga/shared/");

/** One statement, its parameters after it. */
export type Statement = [sql: string, ...params: (string | number)[]];

/**
 * What to do to the table for a release whose static files are `files` (by path, as base64), when it holds `have`:
 * each of the release's kept files that it lacks goes in, the others' time is now, and a file that no release of the
 * last day had goes.
 */
export function releaseFileStatements(files: Record<string, string>, have: ReadonlySet<string>, now: number): Statement[] {
  const kept = Object.entries(files).filter(([p, b64]) => isKept(p) && b64.length * 0.75 <= MAX_BYTES);
  const known = kept.filter(([p]) => have.has(p)).map(([p]) => p);
  // (D1 takes 100 parameters at most in one statement.)
  const groups = Array.from({ length: Math.ceil(known.length / 90) }, (_, i) => known.slice(i * 90, i * 90 + 90));
  return [
    ...kept
      .filter(([p]) => !have.has(p))
      .map(([p, b64]): Statement => ["INSERT INTO release_files (path, body, at) VALUES (?, ?, ?)", p, b64, now]),
    ...groups.map((g): Statement => [`UPDATE release_files SET at = ? WHERE path IN (${g.map(() => "?").join(", ")})`, now, ...g]),
    ["DELETE FROM release_files WHERE at < ?", now - KEEP_MS],
  ];
}

/** The paths the table holds. */
export const HAVE_SQL = "SELECT path FROM release_files";

/** The deploy on Cloudflare's way (worker.ts): through the database's binding, in one transaction. How many went in. */
export async function keepThroughBinding(db: D1, files: Record<string, string>, now: number): Promise<number> {
  const have = new Set(((await db.prepare(HAVE_SQL).all()).results ?? []).map((r) => String(r.path)));
  const statements = releaseFileStatements(files, have, now);
  await db.batch(statements.map(([sql, ...params]) => db.prepare(sql).bind(...params)));
  return statements.filter(([sql]) => sql.startsWith("INSERT")).length;
}
