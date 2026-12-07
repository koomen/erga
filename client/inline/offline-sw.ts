// Erga's service worker, at /erga-sw.js on the app's origin and on a document's pages origin (server/pages/worker.ts):
// the editor's pages open with no connection. It asks the network first, and keeps each good answer in the browser's
// copy; when the network fails, the copy answers. So, online, it never gives an old file. It never answers the API,
// the sign-in or the build check (live.ts). The editor's built files (/_erga/, named by their content's hash) come
// from the copy first: they never change. A tab's page that has no copy at its address gets the copy of the same page
// from before the pencil (or after it: shared/offline.ts, pencilAddress); with none, the request fails as the network did.
//
// The pages that register it (shared/browser/offline.ts) ask it to keep what they loaded before it was theirs, and the
// page's editor puts the page made from its own text in the copy (page-runtime/room/offline-page.ts): an edit made offline
// is in the page that a reload offline opens.
//
// After sign-out it keeps nothing, and answers from the network alone: it reads the "signed out" mark before each
// write, so a restart of the worker doesn't forget it (shared/browser/offline.ts, keepWrite).
//
// Trap: the worker answers the frame's page on the pages origin. Its own fetch doesn't say it's for a frame (Sec-
// Fetch-Dest), and the pages origin would answer with the file as it is, with no reader script and no editor: the
// worker adds `x-erga-page` (shared/offline.ts). tests/e2e/sync/two-people.e2e.ts (the editor in a second tab) loads a frame
// through the worker.
//
// Trap: on a pages origin, a tab's own page is the network's, never the worker's (`pages`). The server sends such a tab
// to the app's host (server/documents/pages-origin.ts, tabAddress), and it knows a tab by Sec-Fetch-Dest, which the
// worker's own fetch doesn't say: through the worker the tab said "Not found". tests/e2e/viewer/reader.e2e.ts opens such a
// tab with the worker there.

// Trap: on the app origin, `/_edge/*` (sign-in, callback, vouch) and any iframe navigation are the network's alone,
// never the worker's. Intercepting `/_edge/vouch` rewrote it with `asked` (changing its mode and adding x-erga-page)
// and could cache a short-lived ticket; a rejected FetchEvent also turned failed fetches into browser network errors.

import { BOOT_PATH, KEPT_AT, keptAddress, OFFLINE_CACHE, PAGE_HEADER, PASS_HEADER, pencilAddress } from "../../shared/offline";
import { keepWrite } from "../../shared/browser/offline";

/** What this script uses of the worker's scope. */
interface ClientLike {
  url: string;
  postMessage(m: unknown): void;
}
interface Scope {
  addEventListener(type: "install" | "activate" | "fetch" | "message" | "online", f: (e: Ev) => void): void;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    get?(id: string): Promise<ClientLike | undefined>;
    matchAll?(opts?: { type?: string }): Promise<readonly ClientLike[]>;
  };
}
interface Ev {
  request: Request;
  clientId?: string;
  source?: { url?: string } | null;
  ports?: readonly MessagePort[];
  data?: { type?: string; urls?: unknown; page?: unknown; prefix?: unknown; token?: unknown };
  respondWith(r: Promise<Response>): void;
  waitUntil(p: Promise<unknown>): void;
}

/** How long a copy is kept after its last good answer: a pages origin's files change address with its token's day. */
const KEEP_MS = 14 * 24 * 3600_000;
/** Reserved top-level segments on a pages origin that are never a document owner's prefix. */
const RESERVED_SEG = /^(d|api|auth|mcp|oauth|tokens|_erga|erga|__erga|_edge)$/;

/** Extracts the document prefix (`/_home/` or `/<owner>/<slug>/`) from a pages-origin pathname, or null. */
function prefixOf(pathname: string): string | null {
  if (pathname.startsWith("/_home/")) return "/_home/";
  const m = /^\/([^/]+)\/([^/]+)\//.exec(pathname);
  return m && !RESERVED_SEG.test(m[1]) ? `/${m[1]}/${m[2]}/` : null;
}

/**
 * `pages`: this is a document's pages origin, not the app's; `crossSite`: pages origin is cross-site to the app;
 * `shared`: single shared pages host (never uses CacheStorage/IndexedDB; only relays in-memory passes per client prefix).
 */
export default function offlineWorker(pages = false, crossSite = false, shared = false): void {
  const sw = self as unknown as Scope;
  const canCache = !shared;
  const passRelay = pages && new URL(location.href).searchParams.has("pass");
  /** Private in-memory pass tokens (`prefix -> 1-hour cookie token`), populated only by /erga-boot. */
  const passes = new Map<string, string>();
  /** Deduplicated waiters when the SW restarted or a 1-hour pass expired and needs a silent /erga-boot refresh. */
  const waiters = new Map<string, { promise: Promise<string | null>; resolve: (t: string | null) => void }>();
  let pruned = 0;
  /** True on a cross-site pages origin after a navigation fell back to OFFLINE_CACHE (so subresources also read cache even if navigator.onLine stays true). */
  let offlineMode = false;

  /** Asks the requesting frame (via its reader script -> viewer -> hidden /erga-boot) for a fresh pass for `prefix`. */
  async function requestPass(clientId: string, prefix: string): Promise<string | null> {
    const existing = waiters.get(prefix);
    if (existing) return existing.promise;
    const targets: ClientLike[] = [];
    try {
      const one = clientId ? await sw.clients.get?.(clientId) : undefined;
      if (one) targets.push(one);
      else if (sw.clients.matchAll) {
        for (const c of await sw.clients.matchAll({ type: "window" })) {
          try {
            const p = new URL(c.url).pathname;
            if (p.startsWith(prefix) || (!shared && p != BOOT_PATH)) targets.push(c);
          } catch {}
        }
      }
    } catch {}
    if (!targets.length) return null;
    let resolveFn!: (t: string | null) => void;
    const promise = new Promise<string | null>((resolve) => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      if (waiters.get(prefix)?.promise == promise) waiters.delete(prefix);
      resolveFn(null);
    }, 6000);
    const done = (t: string | null) => {
      clearTimeout(timer);
      if (waiters.get(prefix)?.promise == promise) waiters.delete(prefix);
      resolveFn(t);
    };
    waiters.set(prefix, { promise, resolve: done });
    for (const c of targets) {
      try {
        c.postMessage({ type: "erga-need-pass", prefix });
      } catch {}
    }
    return promise;
  }

  /** Whether a request should be authenticated via the in-memory pass relay (cookie-less fallback mode). */
  function relayPrefix(r: Request): string | null {
    if (!passRelay) return null;
    if ((r.method != "GET" && r.method != "HEAD") || r.headers.has("x-erga-check")) return null;
    if (r.cache == "only-if-cached" && r.mode != "same-origin") return null;
    const u = new URL(r.url);
    if (u.origin != location.origin) return null;
    if (/^\/(api|auth|mcp|oauth|tokens|__erga|_edge|_erga|erga)(\/|$)|^\/erga-(sw\.js|boot|clear|warm|cookie-check)$/.test(u.pathname))
      return null;
    if (r.mode == "navigate") {
      if (r.destination == "document") return null;
      if (!navigator.onLine || u.searchParams.has("erga-offline")) return null;
    } else if (!navigator.onLine || (canCache && offlineMode)) {
      return null;
    }
    return prefixOf(u.pathname);
  }

  /** Forwards a same-origin document request with `X-Erga-Pass` in `same-origin` mode (preserving the header on CSS/JS/img). */
  async function relay(r: Request, prefix: string, e: Ev): Promise<Response> {
    const nav = r.mode == "navigate";
    // Shared pages host: never attach one document's pass to a subresource request from another document's frame.
    if (shared && !nav && e.clientId) {
      const client = await sw.clients.get?.(e.clientId).catch(() => undefined);
      let ok = false;
      try {
        ok = !!client?.url && new URL(client.url).pathname.startsWith(prefix);
      } catch {}
      if (!ok) return fetch(r);
    }
    const build = (tok: string) => {
      const headers = new Headers(r.headers);
      headers.set(PASS_HEADER, tok);
      if (nav) headers.set(PAGE_HEADER, "1");
      const clean = new URL(r.url);
      clean.searchParams.delete("erga-pass");
      return new Request(clean.href, {
        method: r.method,
        headers,
        mode: "same-origin",
        credentials: "same-origin",
        redirect: nav ? "manual" : r.redirect,
        referrerPolicy: r.referrerPolicy,
      });
    };
    const key = nav ? keptAddress(r.url) : r.url;
    try {
      let token = passes.get(prefix) ?? (await requestPass(e.clientId ?? "", prefix));
      if (!token) return await fetch(asked(r));
      let res = await fetch(build(token));
      if (res.status == 403) {
        if (passes.get(prefix) == token) passes.delete(prefix);
        const fresh = await requestPass(e.clientId ?? "", prefix);
        if (fresh && fresh != token) {
          token = fresh;
          res = await fetch(build(fresh));
        }
      }
      if (nav) offlineMode = false;
      if (canCache && r.method == "GET" && !r.headers.has("range") && res.status == 200 && !res.redirected && res.type != "opaque")
        e.waitUntil(keep(key, res.clone()).catch(() => {}));
      return res;
    } catch {
      if (canCache) {
        const hit = await caches.match(key, { cacheName: OFFLINE_CACHE }).catch(() => undefined);
        if (hit) {
          if (nav) offlineMode = true;
          return hit;
        }
      }
      return nav ? unavailable() : Response.error();
    }
  }

  /** How a request is answered: null, by the network alone. */
  function kind(r: Request): "page" | "built" | "file" | null {
    if (!canCache) return null;
    if (r.method != "GET" || r.headers.has("range") || r.headers.has("x-erga-check")) return null;
    if (r.cache == "only-if-cached" && r.mode != "same-origin") return null;
    const u = new URL(r.url);
    const same = u.origin == location.origin;
    if (same && /^\/(api|auth|mcp|oauth|tokens|__erga|_edge)(\/|$)|^\/erga-(sw\.js|boot|clear|warm|cookie-check)$/.test(u.pathname))
      return null;
    if (same && u.pathname.startsWith("/_erga/")) return "built";
    // Erga's public shared libraries (/erga/*) need no pass cookie and can always be cached by the SW.
    if (same && u.pathname.startsWith("/erga/")) return "file";
    if (r.mode == "navigate") {
      if (pages ? r.destination == "document" : r.destination != "document") return null;
      // On a pages origin: an online frame navigation without erga-offline bypasses the SW so the browser sends
      // Sec-Fetch-Dest: iframe directly and receives/sends its Partitioned __Host-erga-pass cookie. When the app
      // origin's SW served a cached viewer page, viewer-frame-src adds ?erga-offline so this worker intercepts and
      // falls back to OFFLINE_CACHE even when navigator.onLine stays true (e.g. captive portal or site-isolated reload).
      if (pages) {
        const offlineHint = u.searchParams.has("erga-offline");
        const freshBoot = u.searchParams.has("erga-pass") && !offlineHint;
        if (freshBoot && navigator.onLine) {
          offlineMode = false;
          return null;
        }
        if (!offlineHint && !offlineMode && navigator.onLine && crossSite) return null;
      }
      return "page";
    }
    if (pages && crossSite && navigator.onLine && !offlineMode) return null;
    return same || (pages && r.mode == "cors") ? "file" : null;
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

  /**
   * The request as the network gets it. A frame's page on a pages origin: with the header that asks for it as a page
   * (server/documents/pages-origin.ts), since the worker's own fetch doesn't say it's for a frame.
   */
  function asked(r: Request): Request {
    if (!pages || r.mode != "navigate" || !/^i?frame$/.test(r.destination)) return r;
    const headers = new Headers(r.headers);
    headers.set(PAGE_HEADER, "1");
    return new Request(r.url, { headers, credentials: r.credentials, redirect: "manual", referrerPolicy: r.referrerPolicy });
  }

  /** Plain page when a navigation fetch fails with no cached copy, rather than rejecting FetchEvent into a browser error page. */
  function unavailable(): Response {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Erga</title>' +
        '<body style="margin:0;padding:96px 24px;font:15px/1.5 system-ui,sans-serif;background:#fff;color:#1c1c1f">' +
        "<p>Erga couldn\u2019t reach the server to load this page.</p>" +
        '<p><a href="" style="color:inherit">Try again</a></p>',
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
    );
  }

  /** Marks a cached app-origin viewer HTML response so viewer-frame-src passes ?erga-offline to the pages origin's SW. */
  async function markOffline(res: Response): Promise<Response> {
    if (pages || !/^text\/html\b/i.test(res.headers.get("content-type") ?? "")) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    const html = (await res.text()).replace(/<meta name="erga-pages"/i, '<meta name="erga-offline" content="1">$&');
    return new Response(html, { status: res.status, statusText: res.statusText, headers });
  }

  async function answer(r: Request, how: "page" | "built" | "file", e: Ev): Promise<Response> {
    const key = how == "page" ? keptAddress(r.url) : r.url;
    // (A read never makes the copy again: caches.open would, after sign-out.)
    const kept = (at = key) => caches.match(at, { cacheName: OFFLINE_CACHE }).catch(() => undefined);
    if (how == "built" || !navigator.onLine || (pages && offlineMode && how == "file")) {
      const hit = await kept();
      if (hit) {
        if (pages && how == "page") offlineMode = true;
        return how == "page" ? markOffline(hit) : hit;
      }
    }
    try {
      const res = await fetch(asked(r));
      if (pages && how == "page") offlineMode = false;
      // A file that the server sent on to another address (a shared part to its exact build: server/pages/shared.ts)
      // is answered as the file at the address asked, with the same bytes and headers. Firefox fails a worker's answer
      // that was sent on, and the request never ends. It is not kept: the browser keeps the exact build itself.
      if (how == "file" && res.redirected && res.body && res.type != "opaque")
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
      if (res.status == 200 && !res.redirected && res.type != "opaque") e.waitUntil(keep(key, res.clone()).catch(() => {}));
      return res;
    } catch {
      // A tab's page with no copy at its address: the copy from before the pencil, or after it, is the same page.
      const hit = (await kept()) ?? (how == "page" && r.destination == "document" ? await kept(pencilAddress(key)) : undefined);
      if (hit) {
        if (pages && how == "page") offlineMode = true;
        return how == "page" ? markOffline(hit) : hit;
      }
      return how == "page" ? unavailable() : Response.error();
    }
  }

  sw.addEventListener("install", () => void sw.skipWaiting());
  sw.addEventListener("activate", (e) => e.waitUntil(sw.clients.claim().then(() => (canCache ? prune() : undefined))));
  sw.addEventListener("online", () => {
    offlineMode = false;
  });
  sw.addEventListener("fetch", (e) => {
    const pfx = relayPrefix(e.request);
    if (pfx) return void e.respondWith(relay(e.request, pfx, e));
    const how = kind(e.request);
    if (how) e.respondWith(answer(e.request, how, e));
  });
  // Pass tokens from /erga-boot (cookie-less fallback), sign-out clearing, and offline caching (`erga-keep`).
  sw.addEventListener("message", (e) => {
    const d = e.data;
    if (d?.type == "erga-pass" && pages) {
      let fromBoot = false;
      try {
        fromBoot = !!e.source?.url && new URL(e.source.url).pathname == BOOT_PATH;
      } catch {}
      if (!fromBoot || typeof d.prefix != "string" || typeof d.token != "string" || !d.prefix.startsWith("/") || !d.prefix.endsWith("/"))
        return;
      passes.set(d.prefix, d.token);
      waiters.get(d.prefix)?.resolve(d.token);
      e.ports?.[0]?.postMessage({ ok: true });
      return;
    }
    if (d?.type == "erga-clear-pass") {
      passes.clear();
      for (const w of waiters.values()) w.resolve(null);
      waiters.clear();
      return;
    }
    if (d?.type != "erga-keep" || !canCache) return;
    const urls = Array.isArray(d.urls) ? d.urls.filter((u): u is string => typeof u == "string").slice(0, 200) : [];
    const page = typeof d.page == "string" ? d.page : null;
    const one = async (url: string, isPage: boolean) => {
      const same = new URL(url).origin == location.origin;
      if (isPage && !same) return;
      const r = new Request(url, { credentials: "same-origin", mode: same ? "same-origin" : "cors" });
      if (!isPage && !kind(r)) return;
      const key = isPage ? keptAddress(url) : url;
      if (!isPage && (await caches.match(key, { cacheName: OFFLINE_CACHE }))) return;
      await keep(key, await fetch(r));
    };
    e.waitUntil(Promise.all([...(page ? [one(page, true)] : []), ...urls.map((u) => one(u, false))].map((p) => p.catch(() => {}))));
  });
}
