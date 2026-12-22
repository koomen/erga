// Erga's app-origin offline service worker at /api/erga-sw.js (server/pages/worker.ts): keeps the viewer shell, its built
// assets (/_erga/*), shared libraries (/erga/*), and parent-fetch document files (/d/<id>/files/* with
// X-Erga-Parent-Fetch: 1) in Cache Storage so open documents reload with no connection. Network-first for pages and
// document files so online visits never see stale content; cache-first for content-hashed /_erga/* builds;
// stale-while-revalidate for static /erga/* assets (erga.css, fonts, text.js).
//
// After sign-out it keeps nothing and answers from the network alone: it reads the "signed out" mark before each write,
// so a restart of the worker doesn't forget it (shared/browser/offline.ts, keepWrite). The brief pause of optional
// refreshes during sign-in is best effort: the worker can forget it on restart. Tabs keep their own deadline.
//
// Trap: `/_edge/*`, `/oauth2/*` and any iframe navigation are the network's alone, never the worker's.

import { KEPT_AT, keptAddress, OFFLINE_CACHE, PAGE_HEADER, pencilAddress, PF_HEADER } from "../../shared/offline";
import { keepWrite } from "../../shared/browser/offline";
import { signInPending } from "../live/sign-in";

/** What this script uses of the worker's scope. */
interface Scope {
  addEventListener(type: "install" | "activate" | "fetch" | "message", f: (e: Ev) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
}
interface Ev {
  request: Request;
  resultingClientId: string;
  data?: { type?: string; urls?: unknown; page?: unknown; pf?: unknown; until?: unknown };
  respondWith(r: Promise<Response>): void;
  waitUntil(p: Promise<unknown>): void;
}

/** How long a copy is kept after its last good answer. */
const KEEP_MS = 14 * 24 * 3600_000;

export default function offlineWorker(): void {
  const sw = self as unknown as Scope;
  let pruned = 0;
  let pausedUntil = 0;

  /** How a request is answered: null, by the network alone. */
  function kind(r: Request): "page" | "pf-page" | "built" | "shared" | "file" | null {
    if (r.method != "GET" || r.headers.has("range") || r.headers.has("x-erga-check")) return null;
    if (r.cache == "only-if-cached" && r.mode != "same-origin") return null;
    const u = new URL(r.url);
    if (u.origin != location.origin) return null;
    if (
      /^\/(api|auth|mcp|oauth|oauth2|tokens|__erga|_edge|new|scratch)(\/|$)|^\/d\/[^/]+\/(api|export\.(zip|pdf))(\/|$)|^\/erga-(sw\.js|clear)$/.test(
        u.pathname
      )
    )
      return null;
    if (u.pathname.startsWith("/_erga/")) return "built";
    if (u.pathname.startsWith("/erga/")) return u.pathname == "/erga/room.js" || u.pathname == "/erga/steps.js" ? "file" : "shared";
    // Parent-fetch document files fetched by the viewer shell (/d/<id>/files/*): cache on the app origin, separating
    // wrapped HTML pages (X-Erga-Page: 1 -> keptAddress) from raw file reads. Direct requests without
    // X-Erga-Parent-Fetch: 1 never read or write this cache.
    if (/^\/d\/[^/]+\/files\//.test(u.pathname)) {
      if (r.headers.get(PF_HEADER) != "1") return null;
      return r.headers.get(PAGE_HEADER) == "1" ? "pf-page" : "file";
    }
    if (r.mode == "navigate") {
      // On return from single sign-on, fetch(r) changes Sec-Fetch-Dest from document to empty in Chromium.
      // The gate refuses that cross-site request. Let the browser follow each step of the redirect itself.
      if (navigator.onLine && ["/", "/documents", "/setup", "/setup/admin"].includes(u.pathname)) return null;
      return r.destination == "document" ? "page" : null;
    }
    return "file";
  }

  async function keep(key: string, res: Response): Promise<void> {
    if (res.status != 200 || res.redirected || res.type == "opaque") return;
    const headers = new Headers(res.headers);
    headers.set(KEPT_AT, String(Date.now()));
    const body = await res.blob();
    const put = async () =>
      (await caches.open(OFFLINE_CACHE)).put(key, new Response(body, { status: 200, statusText: res.statusText, headers }));
    if ((await keepWrite(put, () => caches.delete(OFFLINE_CACHE))) && Date.now() - pruned > 3600_000) await prune();
  }

  /** Forgets the copies that no good answer renewed for a while. */
  async function prune(): Promise<void> {
    pruned = Date.now();
    const copy = await caches.open(OFFLINE_CACHE);
    for (const req of await copy.keys()) {
      const at = Number((await copy.match(req))?.headers.get(KEPT_AT) ?? 0);
      if (Date.now() - at > KEEP_MS) await copy.delete(req);
    }
  }

  /** Plain page when a navigation fetch fails with no cached copy, rather than rejecting FetchEvent into a browser error page. */
  function unavailable(): Response {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Erga</title>' +
        '<body style="margin:0;padding:96px 24px;font:15px/1.5 system-ui,sans-serif;background:#fff;color:#1c1c1f">' +
        "<p>Erga couldn\u2019t reach the server to load this page.</p>" +
        '<p><a href="" style="color:inherit">Try again</a></p>' +
        '<script>if(parent!=window)parent.postMessage({type:"erga-unavailable"},"*")</script>',
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
    );
  }

  async function answer(r: Request, how: "page" | "pf-page" | "built" | "shared" | "file", e: Ev): Promise<Response> {
    const key = how == "page" || how == "pf-page" ? keptAddress(r.url) : r.url;
    // (A read never makes the copy again: caches.open would, after sign-out.)
    const kept = (at = key) => caches.match(at, { cacheName: OFFLINE_CACHE }).catch(() => undefined);
    if (how == "shared") {
      const fetchShared = async (waitKeep: boolean) => {
        const res = await fetch(r);
        const out =
          res.redirected && res.body && res.type != "opaque"
            ? new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers })
            : res;
        if (out.status == 200 && out.type != "opaque") {
          const saving = keep(key, out.clone()).catch(() => {});
          if (waitKeep) await saving;
          else e.waitUntil(saving);
        }
        return out;
      };
      const hit = await kept();
      if (hit) {
        if (navigator.onLine && !signInPending(pausedUntil, Date.now())) e.waitUntil(fetchShared(true).catch(() => {}));
        return hit;
      }
      try {
        return await fetchShared(false);
      } catch {
        return Response.error();
      }
    }
    const isLiveReload = how == "pf-page" && r.headers.get("x-erga-reload") == "1";
    if (how == "built" || (!navigator.onLine && !isLiveReload)) {
      const hit = await kept();
      if (hit) return hit;
    }
    try {
      const res = await fetch(r);
      // A file that the server sent on to another address (a shared part to its exact build: server/pages/shared.ts)
      // is answered as the file at the address asked, with the same bytes and headers. Firefox fails a worker's answer
      // that was sent on, and the request never ends. Keep /erga/* shared builds so offline parent-fetch pages have them.
      if (how == "file" && res.redirected && res.body && res.type != "opaque") {
        const unwrapped = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
        if (res.status == 200 && new URL(r.url).pathname.startsWith("/erga/")) e.waitUntil(keep(key, unwrapped.clone()).catch(() => {}));
        return unwrapped;
      }
      if (res.status == 200 && !res.redirected && res.type != "opaque") e.waitUntil(keep(key, res.clone()).catch(() => {}));
      return res;
    } catch {
      // A live reload (x-erga-reload: 1) must not silently substitute stale cached HTML when the network drops:
      // let viewer-frames.ts retry or abort the swap keeping the working frame intact.
      if (isLiveReload) return Response.error();
      // A tab's page with no copy at its address: the copy from before the pencil, or after it, is the same page.
      const hit = (await kept()) ?? (how == "page" && r.destination == "document" ? await kept(pencilAddress(key)) : undefined);
      if (hit) return hit;
      return how == "page" ? unavailable() : Response.error();
    }
  }

  sw.addEventListener("install", (e) => e.waitUntil(sw.skipWaiting()));
  sw.addEventListener("activate", (e) => e.waitUntil(sw.clients.claim().then(prune)));
  const returns = new Set<string>();
  sw.addEventListener("fetch", (e) => {
    // Fetching even the last hop of an AWS return here loses Sec-Fetch-Dest: document in Chrome.
    // The browser keeps one resulting client across same-origin redirects. Never keep the callback URL.
    const id = e.resultingClientId;
    if (id && e.request.mode == "navigate" && e.request.destination == "document") {
      if (new URL(e.request.url).pathname == "/oauth2/idpresponse") {
        if (returns.size >= 16) returns.delete(returns.values().next().value!);
        returns.add(id);
      } else if (returns.has(id)) {
        // The callback has redirected. Let the landing page keep its first offline copy.
        pausedUntil = 0;
        return;
      }
    }
    const how = kind(e.request);
    if (how) e.respondWith(answer(e.request, how, e));
  });
  // A page asks it to keep what it loaded before the worker was its own: its address (`page`), its files, and parent-fetch URLs.
  sw.addEventListener("message", (e) => {
    const d = e.data;
    if (d?.type == "erga-sign-in" && typeof d.until == "number") pausedUntil = d.until;
    if (d?.type != "erga-keep" || signInPending(pausedUntil, Date.now())) return;
    const urls = Array.isArray(d.urls) ? d.urls.filter((u): u is string => typeof u == "string").slice(0, 200) : [];
    const page = typeof d.page == "string" ? d.page : null;
    const pf = Array.isArray(d.pf)
      ? d.pf
          .filter(
            (x): x is { url: string; page?: boolean } => !!x && typeof x == "object" && typeof (x as { url?: unknown }).url == "string"
          )
          .slice(0, 200)
      : [];
    const one = async (url: string, isPage: boolean) => {
      if (new URL(url).origin != location.origin) return;
      const r = new Request(url, { credentials: "same-origin", mode: "same-origin" });
      if (!kind(r)) return;
      const key = isPage ? keptAddress(url) : url;
      if (!isPage && (await caches.match(key, { cacheName: OFFLINE_CACHE }))) return;
      await keep(key, await fetch(r));
    };
    const onePf = async (item: { url: string; page?: boolean }) => {
      const u = new URL(item.url);
      if (u.origin != location.origin) return;
      const isDoc = /^\/d\/[^/]+\/files\//.test(u.pathname);
      if (!isDoc && !u.pathname.startsWith("/_erga/") && !u.pathname.startsWith("/erga/")) return;
      const isPfPage = isDoc && item.page === true;
      const key = isPfPage ? keptAddress(item.url) : item.url;
      if (await caches.match(key, { cacheName: OFFLINE_CACHE })) return;
      const headers: Record<string, string> = isDoc
        ? { [PF_HEADER]: "1", "x-erga-keep": "1", ...(isPfPage ? { [PAGE_HEADER]: "1" } : {}) }
        : { "x-erga-keep": "1" };
      const res = await fetch(new Request(item.url, { credentials: "same-origin", mode: "same-origin", cache: "force-cache", headers }));
      const kept =
        res.redirected && res.status == 200 && res.body && res.type != "opaque" && u.pathname.startsWith("/erga/")
          ? new Response(res.body, { status: 200, statusText: res.statusText, headers: res.headers })
          : res;
      await keep(key, kept);
    };
    e.waitUntil(
      Promise.all([...(page ? [one(page, true)] : []), ...urls.map((u) => one(u, false)), ...pf.map(onePf)].map((p) => p.catch(() => {})))
    );
  });
}
