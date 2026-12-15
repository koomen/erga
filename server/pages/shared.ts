// The shared parts: the files of templates/shared/ in the repo, which every Erga gives out at /erga/<path>, on the
// app's origin and on each document's own (server/app.ts). A page links one by that path, with no host, so the same
// page works on every Erga, and on a plain server that holds the folder as `erga`. The build lists them
// (client/build-shared.ts; the manifest's `shared`).
//
//   text (a script, a stylesheet, index.json)   the file as written, checked on each visit (no-cache, an ETag of its
//                                               sha-256): a fix reaches every document, and a visit that has it
//                                               gets a 304 with no body
//   any other file (a typeface, an engine)      a redirect to its exact build, /_erga/shared/<sha-256>/<name>, which
//                                               browsers keep for a year (assets.ts, serveAsset). From a document's
//                                               origin: the app's, one address for every document, so a browser
//                                               fetches an engine one time, not one time for each document
//   a library (room.js, text.js, steps.js)      one line that imports its newest build (assets.ts, serveLibrary)
//
// Agents read the same files as the document /erga/shared (server/operations/shared.ts).
//
// Trap: a script is never sent on to a hashed address. A module's address is its name: the same module at two
// addresses would run two times.

import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import { call, ctx, type Route } from "../http.ts";
import { SHARED_PREFIX, type SharedPart } from "../../shared/assets.ts";
import { FETCHED } from "../../shared/fetched.ts";
import { packageBytes, packageOf } from "./packages.ts";
import type { Platform } from "../platform.ts";
import { assetManifest, libraryOf, serveLibrary } from "./assets.ts";

/** What every answer here says: any origin may load a shared part (a document's page is on its own). */
const OPEN = {
  "Access-Control-Allow-Origin": "*",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "X-Content-Type-Options": "nosniff",
} as const;

/** The address agents name the shared parts by, as a document: a person who opens it gets the list. */
export const SHARED_DOCUMENT = `${SHARED_PREFIX}shared`;

/** The shared part a path names (/erga/<path>), or null: not under /erga/. */
export const sharedPathOf = (path: string) =>
  path.startsWith(SHARED_PREFIX) && path.length > SHARED_PREFIX.length ? path.slice(SHARED_PREFIX.length) : null;

/** The shared parts, by path (the build's list); none before a build. */
export const sharedParts = (): Record<string, SharedPart> => assetManifest()?.shared ?? {};

/**
 * Where the exact builds are, for a request to `url`: this origin, or, from a document's own origin, the app's (one
 * address for every document). Not behind a gate in front: a request from another origin carries no cookie, and the
 * gate refuses it.
 */
export const buildsAt = (platform: Pick<Platform, "deploy" | "signIn">, url: URL) =>
  platform.deploy?.app && platform.deploy.app != url.hostname && platform.signIn?.mode != "gate" ? `https://${platform.deploy.app}` : "";

/** A shared part's text, as the build wrote it (the static files' erga/<path>); null: the static files lack it. */
export async function sharedText(platform: Pick<Platform, "assets">, origin: string, path: string): Promise<Response | null> {
  const r = await platform.assets(new Request(new URL(SHARED_PREFIX + path, origin)));
  if (r.ok) return r;
  await r.body?.cancel();
  return null;
}

/** GET /erga/<path>: the shared part there (see above); a path that names none is a 404 that nothing keeps. */
export const serveShared = (path: string): Route =>
  Effect.gen(function* () {
    const { request, url, platform } = yield* ctx;
    const library = libraryOf(url.pathname);
    if (library) return serveLibrary(library, request);
    if (SHARED_PREFIX + path == SHARED_DOCUMENT)
      return HttpServerResponse.empty({
        status: 302,
        headers: { Location: `${SHARED_PREFIX}index.json`, "Cache-Control": "no-cache", ...OPEN },
      });
    // (A typeface of the pinned list is no part of the build: its address goes on to its exact build all the same.)
    const part = sharedParts()[path] ?? FETCHED[path];
    const missing = HttpServerResponse.text("Not found", { status: 404, headers: { "Cache-Control": "no-store", ...OPEN } });
    // A package of Typst's registry is no part of the build either: the server fetches it one time and keeps it.
    const pack = packageOf(path);
    if (pack) {
      const bytes = yield* call(() => packageBytes(platform, pack));
      if (!bytes) return missing;
      return HttpServerResponse.uint8Array(bytes, {
        contentType: "application/gzip",
        headers: { "Cache-Control": "public, max-age=31536000, immutable", ...OPEN },
      });
    }
    if (!part?.sha256) return missing;
    if (part.at)
      return HttpServerResponse.empty({
        status: 302,
        headers: { Location: buildsAt(platform, url) + part.at, "Cache-Control": "no-cache", ...OPEN },
      });
    const etag = `"${part.sha256}"`;
    const headers = { "Cache-Control": "no-cache", ETag: etag, "Content-Type": part.type, ...OPEN };
    const has = request.headers.get("if-none-match");
    if (has && has.split(",").some((t) => t.trim().replace(/^W\//, "") == etag)) return HttpServerResponse.empty({ status: 304, headers });
    const file = yield* call(() => sharedText(platform, url.origin, path));
    if (!file) return missing;
    return HttpServerResponse.raw(new Response(request.method == "HEAD" ? null : file.body, { status: 200, headers }));
  });
