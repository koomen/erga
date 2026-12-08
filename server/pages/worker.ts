// Erga's service worker (client/inline/offline-sw.ts), at /erga-sw.js on the app's origin and on a document's own
// pages origin: the editor's pages open with no connection. It's the only service worker a pages origin takes (server/app.ts):
// its address is outside the document's files (/<owner>/<slug>/...), so no file of a document can be it, or take its place.

import * as Base64 from "effect/encoding/Base64";
import { HttpServerResponse } from "effect/http";
import { fromWeb } from "../http.ts";
import { sha256 } from "../../shared/bytes.ts";
import { PAGES_VARY, parentFetchLoaderCsp, parentFetchLoaderHtml } from "../../shared/offline.ts";
import { inlineCall, inlineFunction } from "./inline.ts";

export { CLEAR_PATH, WORKER_PATH } from "../../shared/offline.ts";

/**
 * The worker's script: asked again on each visit (no-cache), so a new release's comes at once.
 * `pages`: for a document's pages origin. `crossSite`: the pages origin is cross-site to the app origin.
 */
export const serveWorker = (pages: boolean, crossSite = false) =>
  HttpServerResponse.text(`(${inlineFunction("offline-sw")})(${pages},${crossSite});\n`, {
    contentType: "text/javascript; charset=utf-8",
    headers: { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", Vary: "Service-Worker" },
  });

/** Erga's parent-fetch service worker (client/inline/parent-fetch-sw.ts), for pages origins when parent_fetch_frames is on. */
export const serveParentFetchWorker = () =>
  HttpServerResponse.text(`(${inlineFunction("parent-fetch-sw")})();\n`, {
    contentType: "text/javascript; charset=utf-8",
    headers: {
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Service-Worker-Allowed": "/",
      Vary: "Service-Worker",
    },
  });

const loaderCache = new Map<string, Promise<{ html: string; csp: string }>>();

/**
 * The one public loader page for parent-fetch frames (client/inline/parent-fetch-loader.ts). Identical bytes for every
 * document on this server: carries no document content and no credentials.
 */
export async function serveParentFetchLoader(appOrigin: string | null, localPort: string | null) {
  const app = appOrigin ?? "";
  const port = localPort ?? "";
  const key = `${app}|${port}`;
  let entry = loaderCache.get(key);
  if (!entry) {
    entry = (async () => {
      const script = inlineCall("parent-fetch-loader", app, port);
      const hash = Base64.encode(await sha256(script));
      const ancestors = app || `http://localhost${port} http://127.0.0.1${port}`;
      return { html: parentFetchLoaderHtml(script), csp: parentFetchLoaderCsp(hash, ancestors) };
    })();
    if (loaderCache.size > 16) loaderCache.clear();
    loaderCache.set(key, entry);
  }
  const { html, csp } = await entry;
  return fromWeb(
    new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, no-cache",
        "Content-Security-Policy": csp,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        Vary: PAGES_VARY,
      },
    })
  );
}

/** The page that deletes a pages origin's offline copies and expires its pass cookies, for sign-out (client/inline/offline-clear.ts). */
export const serveClear = (clearCookies: readonly string[] = []) => {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const cookie of clearCookies) headers.append("Set-Cookie", cookie);
  return fromWeb(
    new Response(`<!doctype html><meta charset="utf-8"><title>Erga</title><script>${inlineCall("offline-clear")}</script>`, {
      status: 200,
      headers,
    })
  );
};
