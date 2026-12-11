// The app's static files: this version's, and the editor's files of the releases of the last day, which each deploy put
// in the database before the Worker that names them (deploy/hosts/cloudflare/deployer/release-files.ts). While a release
// rolls out, two versions answer at once and each version's static files are its own: a page of the new release named
// chunk-76kp15ar.js, and the old version, still answering, had none (Pete's, 2026-12-11). After it, a page open from
// before imports a chunk of its release's that it didn't need yet.

import { mimeOf } from "../document/api/view";
import { fromBase64 } from "../shared/bytes";
import type { Env } from "./env";

/** The static file for `request`, or the release's file of the last day at its address, or the static files' miss. */
export async function assetsOf(env: Env, request: Request): Promise<Response> {
  const found = await env.ASSETS.fetch(request);
  const path = new URL(request.url).pathname;
  if (found.status != 404 || !env.DB || !path.startsWith("/_erga/") || path.startsWith("/_erga/shared/")) return found;
  const row = await env.DB.prepare("SELECT body FROM release_files WHERE path = ?1")
    .bind(path)
    .first<{ body: string }>()
    .catch(() => null);
  if (!row) return found;
  await found.body?.cancel();
  return new Response(fromBase64(row.body), { headers: { "Content-Type": mimeOf(path) ?? "application/octet-stream" } });
}
