// Erga's service workers at /erga-sw.js: on the app origin (client/inline/offline-sw.ts) for offline caching, and on a
// document's pages origin (client/inline/parent-fetch-sw.ts) to relay frame fetches to the viewer shell over a port.
// It is the only service worker either origin serves (server/app.ts).

import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import { HttpServerResponse } from "effect/http";
import { fromWeb } from "../http.ts";
import { sha256 } from "../../shared/bytes.ts";
import { PAGES_VARY, parentFetchLoaderCsp, parentFetchLoaderHtml } from "../../shared/offline.ts";
import { inlineCall, inlineFunction } from "./inline.ts";

export { CLEAR_PATH, WORKER_PATH } from "../../shared/offline.ts";

const etagOf = async (text: string) => `"${Base64Url.encode((await sha256(text)).slice(0, 16))}"`;

const matchesEtag = (request: Request | undefined, etag: string): boolean =>
  !!request?.headers
    .get("if-none-match")
    ?.split(",")
    .some((t) => {
      const s = t.trim();
      return s == "*" || s.replace(/^W\//, "") == etag;
    });

const workerCache = new Map<string, Promise<{ body: string; etag: string }>>();

function cachedWorker(name: "offline-sw" | "parent-fetch-sw") {
  let entry = workerCache.get(name);
  if (!entry) {
    entry = (async () => {
      const body = `(${inlineFunction(name)})();\n`;
      return { body, etag: await etagOf(body) };
    })();
    workerCache.set(name, entry);
  }
  return entry;
}

/** The app-origin offline worker's script: asked again on each visit (no-cache), with ETag for 304 when unchanged. */
export async function serveWorker(request?: Request) {
  const { body, etag } = await cachedWorker("offline-sw");
  const headers = { "Cache-Control": "no-cache", ETag: etag, "X-Content-Type-Options": "nosniff", Vary: "Service-Worker" };
  if (matchesEtag(request, etag)) return HttpServerResponse.empty({ status: 304, headers });
  return HttpServerResponse.text(body, { contentType: "text/javascript; charset=utf-8", headers });
}

/** Erga's parent-fetch service worker (client/inline/parent-fetch-sw.ts), served on every pages origin. */
export async function serveParentFetchWorker(request?: Request) {
  const { body, etag } = await cachedWorker("parent-fetch-sw");
  const headers = {
    "Cache-Control": "no-cache",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    "Service-Worker-Allowed": "/",
    Vary: "Service-Worker",
  };
  if (matchesEtag(request, etag)) return HttpServerResponse.empty({ status: 304, headers });
  return HttpServerResponse.text(body, { contentType: "text/javascript; charset=utf-8", headers });
}

const loaderCache = new Map<string, Promise<{ html: string; csp: string; etag: string }>>();

/**
 * The one public loader page for parent-fetch frames (client/inline/parent-fetch-loader.ts). Identical bytes for every
 * document on this server: carries no document content and no credentials.
 */
export async function serveParentFetchLoader(appOrigin: string | null, localPort: string | null, request?: Request) {
  const app = appOrigin ?? "";
  const port = localPort ?? "";
  const key = `${app}|${port}`;
  let entry = loaderCache.get(key);
  if (!entry) {
    entry = (async () => {
      const script = inlineCall("parent-fetch-loader", app, port);
      const hash = Base64.encode(await sha256(script));
      const ancestors = app || `http://localhost${port} http://127.0.0.1${port}`;
      const html = parentFetchLoaderHtml(script);
      const csp = parentFetchLoaderCsp(hash, ancestors);
      return { html, csp, etag: await etagOf(`${html}\0${csp}`) };
    })();
    if (loaderCache.size > 16) loaderCache.clear();
    loaderCache.set(key, entry);
  }
  const { html, csp, etag } = await entry;
  if (matchesEtag(request, etag)) {
    return fromWeb(
      new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "public, no-cache",
          ETag: etag,
          Vary: PAGES_VARY,
        },
      })
    );
  }
  return fromWeb(
    new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, no-cache",
        ETag: etag,
        "Content-Security-Policy": csp,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        Vary: PAGES_VARY,
      },
    })
  );
}

/** The page that deletes a pages origin's offline copies and loader cache, for sign-out (client/inline/offline-clear.ts). */
export const serveClear = (appOrigin: string | null = null, localPort: string | null = null) => {
  const app = appOrigin ?? "";
  const port = localPort ?? "";
  const ancestors = app || `http://localhost${port} http://127.0.0.1${port}`;
  return fromWeb(
    new Response(`<!doctype html><meta charset="utf-8"><title>Erga</title><script>${inlineCall("offline-clear", app, port)}</script>`, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": `frame-ancestors ${ancestors}`,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        Vary: PAGES_VARY,
      },
    })
  );
};
