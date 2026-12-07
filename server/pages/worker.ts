// Erga's service worker (client/inline/offline-sw.ts), at /erga-sw.js on the app's origin and on a document's own
// pages origin: the editor's pages open with no connection. It's the only service worker a pages origin takes (server/app.ts):
// its address is outside the document's files (/<owner>/<slug>/...), so no file of a document can be it, or take its place.

import * as Base64 from "effect/encoding/Base64";
import { HttpServerResponse } from "effect/http";
import { randomBytes } from "../../shared/bytes.ts";
import { fromWeb } from "../http.ts";
import { inlineCall, inlineFunction } from "./inline.ts";

export { BOOT_PATH, CLEAR_PATH, COOKIE_CHECK_PATH, WORKER_PATH } from "../../shared/offline.ts";

/**
 * The worker's script: asked again on each visit (no-cache), so a new release's comes at once.
 * `pages`: for a document's pages origin. `crossSite`: the pages origin is cross-site to the app origin.
 * `shared`: single shared pages host (never uses CacheStorage/IndexedDB; only relays in-memory passes per client prefix).
 */
export const serveWorker = (pages: boolean, crossSite = false, shared = false) =>
  HttpServerResponse.text(`(${inlineFunction("offline-sw")})(${pages},${crossSite},${shared});\n`, {
    contentType: "text/javascript; charset=utf-8",
    headers: { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
  });

/** Erga-only bootstrap page (/erga-boot) on a pages origin: arms /erga-sw.js?pass=1 with a 1-hour pass token in private worker memory. */
export const serveBoot = (
  config: { prefix: string; token: string; shell: string; to: string | null; silent: boolean; sw: boolean },
  setCookie?: string
): Response => {
  const nonce = Base64.encode(randomBytes(16));
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": `frame-ancestors ${config.shell}; script-src 'nonce-${nonce}'; worker-src 'self'; child-src 'self'; object-src 'none'; base-uri 'self'`,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Erga</title><script nonce="${nonce}">${inlineCall("pages-boot", config)}</script>`,
    { status: 200, headers }
  );
};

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
