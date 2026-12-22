// The files of the page in the document's frame, from this page: the frame's worker (client/inline/parent-fetch-sw.ts)
// has no sign-in, so it asks here for each file over a port, and this page fetches it as the person. Also the person's
// copy of the document's files, for the version that a live page answer unlocked, and the start of the first page's
// fetch before the frame asks for it. client/inline/viewer-frames.ts owns the frames themselves, and says which window gets a port.

import {
  badRel,
  DOC_FILES_CACHE,
  docFileCacheKey,
  docFileCachePrefix,
  KEPT_AT,
  PAGE_HEADER,
  PF_HEADER,
  SIGNED_OUT,
  VER_HEADER,
} from "../../shared/offline";

const PF_HEADERS = [
  "content-type",
  "content-range",
  "accept-ranges",
  "content-length",
  "content-disposition",
  "etag",
  "last-modified",
  "cache-control",
  "referrer-policy",
  "x-content-type-options",
];
/** Responses larger than 256 KiB stream in chunks over MessagePort with backpressure instead of buffering whole in RAM. */
const STREAM_MIN = 256 * 1024;
const STREAM_CREDITS = 4;

interface ActiveStream {
  ac: AbortController;
  credits: number;
  wake?: () => void;
}

const toBuf = (b: Uint8Array): ArrayBuffer =>
  b.byteOffset == 0 && b.byteLength == b.buffer.byteLength && b.buffer instanceof ArrayBuffer ? b.buffer : b.slice().buffer;

/** The page's meta `name`, or "". */
export const meta = (name: string) => document.querySelector<HTMLMetaElement>('meta[name="' + name + '"]')?.content ?? "";

/** The files for the frame's page on the origin `pages`. `failed`: the page itself could not be had. */
export function frameFiles(pages: string, failed: () => void) {
  const docId = meta("erga-doc");
  const person = meta("erga-person");
  const userParam = new URLSearchParams(location.search).get("user");
  const userQuery = userParam ? "?user=" + encodeURIComponent(userParam) : "";
  /** Live document version unlocked by this page's live HTML response; null until unlocked or after 401/403/eviction. */
  let unlockedVer: string | null = null;
  const isSignedOut = async (): Promise<boolean> => {
    try {
      return typeof indexedDB != "undefined" && (await indexedDB.databases()).some((d) => d.name == SIGNED_OUT);
    } catch {
      return false;
    }
  };
  const clearDocCache = async (keepVer?: string): Promise<void> => {
    if (!keepVer) unlockedVer = null;
    if (!docId || typeof caches == "undefined") return;
    try {
      const names = await caches.keys();
      if (!names.includes(DOC_FILES_CACHE)) return;
      const c = await caches.open(DOC_FILES_CACHE);
      const pfx = docFileCachePrefix(location.origin, docId);
      const keep = keepVer && person ? `${pfx}${encodeURIComponent(person)}/${encodeURIComponent(keepVer)}/` : null;
      for (const req of await c.keys()) {
        if (req.url.startsWith(pfx) && (!keep || !req.url.startsWith(keep))) await c.delete(req);
      }
    } catch {}
  };
  const writeDocCache = async (key: string, statusText: string, headers: [string, string][], body: ArrayBuffer, expectedVer: string) => {
    if (typeof caches == "undefined" || unlockedVer != expectedVer || (await isSignedOut())) return;
    try {
      const c = await caches.open(DOC_FILES_CACHE);
      await c.put(key, new Response(body, { status: 200, statusText, headers }));
      if (await isSignedOut()) await caches.delete(DOC_FILES_CACHE).catch(() => {});
      else if (unlockedVer != expectedVer) await c.delete(key).catch(() => {});
    } catch {}
  };
  const pfPorts = new Set<MessagePort>();
  /** The last ask of each frame's window that got its port (the loader's, the page's: its number). */
  const pfAsked = new WeakMap<MessageEventSource, number>();
  const portStreams = new Map<MessagePort, Map<number, ActiveStream>>();
  const pfFetched: { url: string; page: boolean }[] = [];
  const pfSeen = new Set<string>();
  const pfWatchers = new Set<(item: { url: string; page: boolean }, uncontrolled?: boolean) => void>();
  const isUncontrolled = () => typeof navigator == "undefined" || !navigator.serviceWorker?.controller;
  const notePf = (url: string, page: boolean, uncontrolled = false) => {
    if (pfFetched.length >= 200) return;
    const k = `${page ? 1 : 0}|${url}`;
    if (pfSeen.has(k)) return;
    pfSeen.add(k);
    const item = { url, page };
    pfFetched.push(item);
    for (const cb of pfWatchers)
      try {
        cb(item, uncontrolled);
      } catch {}
  };
  const pagesPrefix = () => {
    let prefix = "/";
    try {
      prefix = new URL(meta("erga-pages"), location.href).pathname;
    } catch {}
    return prefix.endsWith("/") ? prefix : prefix + "/";
  };
  const pageFetchTarget = (url: string): string | null => {
    if (!docId) return null;
    let u: URL;
    try {
      u = new URL(url, location.href);
    } catch {
      return null;
    }
    const prefix = pagesPrefix();
    if (!u.pathname.startsWith(prefix)) return null;
    const rel = u.pathname.slice(prefix.length);
    if (badRel(rel) || /[?&]erga-v=/.test(u.search)) return null;
    return `${location.origin}/d/${encodeURIComponent(docId)}/files/${rel}${userQuery}`;
  };
  let prefetched: { url: string; ac: AbortController; res: Promise<Response>; uncontrolled: boolean } | null = null;
  /** The last page the frame got, as the server sent it (its pathname on the pages origin): for the page's editor (ergaFrames.served). */
  let served: { path: string; text: string } | null = null;
  const clearPrefetch = () => {
    if (!prefetched) return;
    prefetched.ac.abort();
    prefetched = null;
  };
  const prefetchPage = (url: string) => {
    clearPrefetch();
    const targetUrl = pageFetchTarget(url);
    if (!targetUrl) return;
    const uncontrolled = isUncontrolled();
    const ac = new AbortController();
    const res = fetch(targetUrl, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-cache",
      headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1", [VER_HEADER]: "1" },
      signal: ac.signal,
    });
    res.catch(() => {});
    // Record uncontrolled prefetches immediately so keepOffline() always includes the first page in erga-keep
    // even if the app SW activates and claims the page before the iframe consumes this prefetch.
    if (uncontrolled) notePf(targetUrl, true, true);
    prefetched = { url: targetUrl, ac, res, uncontrolled };
  };
  const closePort = (p: MessagePort, notify: boolean) => {
    pfPorts.delete(p);
    const map = portStreams.get(p);
    if (map) {
      for (const st of map.values()) {
        st.ac.abort();
        const w = st.wake;
        st.wake = undefined;
        w?.();
      }
      portStreams.delete(p);
    }
    try {
      if (notify) p.postMessage({ type: "erga-pf-bye" });
      p.onmessage = null;
      p.close();
    } catch {}
  };
  async function serveParentFetch(
    port: MessagePort,
    msg: {
      id: number;
      path?: unknown;
      search?: unknown;
      method?: unknown;
      range?: unknown;
      navigate?: unknown;
      pageHeader?: unknown;
      bypass?: unknown;
    }
  ): Promise<void> {
    const id = msg.id;
    try {
      port.postMessage({ type: "erga-pf-ack", id });
    } catch {
      return;
    }
    const fail = (status: number, text: string) => {
      const body = new TextEncoder().encode(text).buffer;
      try {
        port.postMessage({ id, status, statusText: text, headers: [["content-type", "text/plain; charset=utf-8"]], body }, [body]);
      } catch {}
    };
    const method = msg.method == "HEAD" ? "HEAD" : msg.method == "GET" ? "GET" : null;
    if (!method) return fail(405, "Method not allowed");
    if (typeof msg.path != "string" || !docId) return fail(400, "Bad request");
    let targetUrl: string;
    let isPage = false;
    let docRel: string | null = null;
    let fetchCache: RequestCache = "no-cache";
    const headers: Record<string, string> = {};
    if (msg.path.startsWith("/_erga/")) {
      if (badRel(msg.path.slice(7))) return fail(403, "Forbidden");
      targetUrl = `${location.origin}${msg.path}`;
      fetchCache = "force-cache";
    } else if (msg.path.startsWith("/erga/")) {
      if (badRel(msg.path.slice(6))) return fail(403, "Forbidden");
      targetUrl = `${location.origin}${msg.path}`;
      fetchCache = "default";
    } else {
      const prefix = pagesPrefix();
      if (msg.path == prefix.slice(0, -1)) {
        try {
          port.postMessage({ id, redirect: prefix });
        } catch {}
        return;
      }
      if (!msg.path.startsWith(prefix)) return fail(404, "Not found");
      const rel = msg.path.slice(prefix.length);
      if (badRel(rel)) return fail(403, "Forbidden");
      docRel = rel;
      headers[PF_HEADER] = "1";
      isPage = msg.navigate === true || msg.pageHeader === true;
      if (isPage) {
        headers[PAGE_HEADER] = "1";
        if (typeof msg.search == "string" && /[?&]erga-v=/.test(msg.search)) headers["x-erga-reload"] = "1";
      }
      targetUrl = `${location.origin}/d/${encodeURIComponent(docId)}/files/${rel}${userQuery}`;
    }
    const range = typeof msg.range == "string" && msg.range ? msg.range : null;
    let hit: typeof prefetched = null;
    if (isPage && prefetched) {
      if (method == "GET" && !range && !headers["x-erga-reload"] && prefetched.url == targetUrl) {
        hit = prefetched;
        prefetched = null;
      } else {
        clearPrefetch();
      }
    }
    if (range) {
      headers.Range = range;
      fetchCache = "no-store";
    } else if (method == "GET") {
      notePf(targetUrl, isPage, hit ? hit.uncontrolled : isUncontrolled());
    }
    const hasQuery = typeof msg.search == "string" && msg.search.length > 0;
    const bypass = msg.bypass === true;
    const subVer = docRel != null && !isPage && method == "GET" && !range && !hasQuery && !bypass && person ? unlockedVer : null;
    const subCacheKey = subVer && docRel != null ? docFileCacheKey(location.origin, person, docId, subVer, docRel) : null;
    if (bypass && docRel != null && !isPage) fetchCache = "no-store";
    if (docRel != null && method == "GET" && !range && (isPage || subCacheKey || bypass)) headers[VER_HEADER] = "1";
    const ac = hit ? hit.ac : new AbortController();
    const st: ActiveStream = { ac, credits: STREAM_CREDITS };
    const map = portStreams.get(port);
    map?.set(id, st);
    let streaming = false;
    try {
      const rawCached =
        subCacheKey && typeof caches != "undefined"
          ? await caches.match(subCacheKey, { cacheName: DOC_FILES_CACHE }).catch(() => undefined)
          : undefined;
      const cached = rawCached && !(await isSignedOut()) ? rawCached : undefined;
      if (rawCached && !cached) {
        unlockedVer = null;
        void caches.delete(DOC_FILES_CACHE).catch(() => {});
      }
      const res =
        cached ??
        (await (hit
          ? hit.res
          : fetch(targetUrl, {
              method,
              credentials: "same-origin",
              cache: fetchCache,
              headers,
              signal: ac.signal,
            })));
      if (docRel != null && !cached) {
        if (res.status == 401 || res.status == 403) {
          void clearDocCache();
        } else if (isPage && res.ok && res.headers.get("x-erga-redirect") == null && !res.headers.has(KEPT_AT)) {
          const liveVer = res.headers.get(VER_HEADER);
          if (liveVer) {
            unlockedVer = liveVer;
            void clearDocCache(liveVer);
          } else {
            unlockedVer = null;
          }
        } else if (
          !isPage &&
          headers[VER_HEADER] == "1" &&
          res.ok &&
          !res.headers.has(KEPT_AT) &&
          unlockedVer &&
          res.headers.get(VER_HEADER) != unlockedVer
        ) {
          void clearDocCache();
        }
      }
      if (isPage && !res.ok) failed();
      const redir = res.headers.get("x-erga-redirect");
      if (redir != null) {
        port.postMessage({ id, redirect: redir });
        return;
      }
      const outHeaders: [string, string][] = [];
      const cacheHeaders: [string, string][] = [];
      const encoded = res.headers.has("content-encoding");
      for (const h of PF_HEADERS) {
        if (h == "content-length" && encoded) continue;
        const v = res.headers.get(h);
        if (v != null) {
          outHeaders.push([h, v]);
          cacheHeaders.push([h, v]);
        }
      }
      const frameCsp = res.headers.get("x-erga-frame-csp");
      if (frameCsp) {
        outHeaders.push(["content-security-policy", frameCsp]);
        cacheHeaders.push(["x-erga-frame-csp", frameCsp]);
      }
      const noBody = method == "HEAD" || res.status == 204 || res.status == 304 || !res.body;
      if (noBody) {
        port.postMessage({ id, status: res.status, statusText: res.statusText, headers: outHeaders, body: null });
        return;
      }
      const reader = res.body.getReader();
      const page = isPage && method == "GET" && res.ok ? { path: msg.path, text: "", dec: new TextDecoder() } : null;
      const pushChunk = async (chunk: Uint8Array) => {
        while (st.credits <= 0 && !ac.signal.aborted) {
          await new Promise<void>((r) => {
            st.wake = r;
          });
        }
        if (ac.signal.aborted) return;
        st.credits--;
        const buf = toBuf(chunk);
        port.postMessage({ type: "erga-pf-chunk", id, data: buf }, [buf]);
      };
      const bufs: Uint8Array[] = [];
      let total = 0;
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        if (page) page.text += page.dec.decode(value, { stream: true });
        if (!streaming) {
          bufs.push(value);
          total += value.byteLength;
          if (total > STREAM_MIN) {
            streaming = true;
            port.postMessage({ type: "erga-pf-head", id, status: res.status, statusText: res.statusText, headers: outHeaders });
            const merged = new Uint8Array(total);
            let off = 0;
            for (const b of bufs.splice(0)) {
              merged.set(b, off);
              off += b.byteLength;
            }
            await pushChunk(merged);
          }
        } else {
          await pushChunk(value);
        }
      }
      if (ac.signal.aborted) {
        void reader.cancel().catch(() => {});
        return;
      }
      if (page) served = { path: page.path, text: page.text + page.dec.decode() };
      if (streaming) {
        port.postMessage({ type: "erga-pf-end", id });
      } else {
        let body: ArrayBuffer;
        if (bufs.length == 1) {
          body = toBuf(bufs[0]);
        } else {
          const out = new Uint8Array(total);
          let off = 0;
          for (const b of bufs) {
            out.set(b, off);
            off += b.byteLength;
          }
          body = out.buffer;
        }
        if (
          !cached &&
          subCacheKey &&
          subVer &&
          res.status == 200 &&
          !res.headers.has(KEPT_AT) &&
          res.headers.get(VER_HEADER) == subVer &&
          !/no-store/i.test(res.headers.get("cache-control") ?? "")
        ) {
          void writeDocCache(subCacheKey, res.statusText, cacheHeaders, body.slice(0), subVer);
        }
        port.postMessage({ id, status: res.status, statusText: res.statusText, headers: outHeaders, body }, [body]);
      }
    } catch {
      if (ac.signal.aborted) return;
      if (isPage) failed();
      if (streaming) {
        try {
          port.postMessage({ type: "erga-pf-err", id });
        } catch {}
      } else fail(502, "Parent fetch failed");
    } finally {
      map?.delete(id);
    }
  }
  addEventListener("pagehide", () => {
    clearPrefetch();
    for (const p of [...pfPorts]) closePort(p, true);
  });
  return {
    /** What the frame got so far, and `watch` for what it gets from now on: shared/browser/offline.ts keeps them. */
    fetched: pfFetched,
    watch: (cb: (item: { url: string; page: boolean }, uncontrolled?: boolean) => void) => {
      pfWatchers.add(cb);
    },
    served: (path: string) => (served?.path == path ? served.text : null),
    prefetch: prefetchPage,
    clearPrefetch,
    /** No file comes from the person's copy until the next live page answer. */
    lock: () => {
      unlockedVer = null;
    },
    clearCopy: () => clearDocCache(),
    /** Gives the frame's window a port to ask on, for its ask number `ask`. */
    open(source: Window, ask: unknown) {
      // One port for an ask (its number), however often a busy tab finds it waiting. A loader repeats its ask each
      // 250 ms until a port comes, and takes the first port: a port for each repeat closed the first one at the fifth
      // (below), and the frame loaded the loader again, for as long as the tab was busy. A page's worker asks again
      // each 2.5 s (client/inline/parent-fetch-sw.ts): each further port took the place of the one in use.
      if (typeof ask == "number") {
        if (pfAsked.get(source) === ask) return;
        pfAsked.set(source, ask);
      }
      const ch = new MessageChannel();
      if (pfPorts.size >= 4) {
        let evict: MessagePort | undefined;
        for (const p of pfPorts)
          if (!portStreams.get(p)?.size) {
            evict = p;
            break;
          }
        evict ??= pfPorts.values().next().value;
        if (evict) closePort(evict, true);
      }
      pfPorts.add(ch.port1);
      const map = new Map<number, ActiveStream>();
      portStreams.set(ch.port1, map);
      ch.port1.onmessage = (ev) => {
        const d = ev.data;
        if (!d) return;
        if (d.type == "erga-pf-bye") {
          closePort(ch.port1, false);
          return;
        }
        if (typeof d.id != "number") return;
        if (d.type == "erga-pf-fetch") {
          void serveParentFetch(ch.port1, d);
          return;
        }
        const st = map.get(d.id);
        if (!st) return;
        if (d.type == "erga-pf-pull") {
          st.credits++;
          const w = st.wake;
          st.wake = undefined;
          w?.();
        } else if (d.type == "erga-pf-cancel") {
          map.delete(d.id);
          st.ac.abort();
          const w = st.wake;
          st.wake = undefined;
          w?.();
        }
      };
      source.postMessage({ type: "erga-pf-port" }, pages, [ch.port2]);
    },
  };
}
