// The document's frame, for every script on a document's page (server/pages/viewer.ts): the frame (#frame, the page
// on its pages origin `pages`), the address of the page it shows, whether a message came from it, and sending to it. And the page's address with ?edit
// or without (ergaWithEdit, the rest of its query kept), and whether this one has it (ergaEditAddress).
//
// Trap: #frame is not one element for the tab's life. `reload` loads the page again in a new frame, which is #frame
// from that moment (every script talks to the new page), under the old one, which shows until the new page has the
// same view (client/common/frame-swap.ts). A failed load (`retry`) also replaces #frame with a fresh clone. Code asks
// `ergaFrames.frame` each time, and keeps no copy of the element.

import { initial, READY_MS, RETRY_MS, step, WAIT_MS, type SwapEvent } from "../common/frame-swap";
import { ms } from "../../shared/browser/timescale";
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

export default function viewerFrames(pages: string): void {
  const frame = () => document.getElementById("frame") as HTMLIFrameElement | null;
  const meta = (name: string) => document.querySelector<HTMLMetaElement>('meta[name="' + name + '"]')?.content ?? "";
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
      if (isPage && !res.ok) {
        const cur = frame();
        if (cur) pfBooted.delete(cur);
      }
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
      if (isPage) {
        const cur = frame();
        if (cur) pfBooted.delete(cur);
      }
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
  // Frames that have already spoken from `pages` (their page is up there: never postMessage to about:blank or an error
  // page).
  // Trap: keep a WeakSet, never a single `up` frame. On a reload swap the new frame sends `erga-nav` before
  // `erga-hello`; a single variable is overwritten on `erga-nav`, so `erga-hello` no longer sees that `old` had
  // spoken and skips `erga-leave`, losing keys typed while the page loads again.
  const spoke = new WeakSet<HTMLIFrameElement>();
  /** Frames currently running the public parent-fetch loader (alive, so watchLoad doesn't fire `silent`, but not yet `spoke`). */
  const pfBooted = new WeakSet<HTMLIFrameElement>();
  /** Each frame's wait for its loader's worker (READY_MS): from the loader's `erga-pf-boot` to its first answer. */
  const pfWaits = new WeakMap<HTMLIFrameElement, ReturnType<typeof setTimeout>>();
  const stopWait = (el: HTMLIFrameElement) => {
    clearTimeout(pfWaits.get(el));
    pfWaits.delete(el);
  };
  /** The frame's loader got no worker in time. (A frame that showed a page may have another one now: client/viewer/nav.ts.) */
  const lost = (n: number) => {
    if (swap.at == "one") lastUrl = window.ergaFrames.src() + location.hash;
    act({ type: "lost", n });
  };
  const sameOrigin = (el: HTMLIFrameElement) => {
    const w = el.contentWindow;
    if (!w) return false;
    try {
      void w.location.href;
      return true;
    } catch {
      return false;
    }
  };
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };
  const clearFailed = () => document.querySelector(".erga-frame-failed")?.remove();
  /** Watches a frame's `load` for a silent cross-origin error page (e.g. ERR_CONNECTION_CLOSED). */
  const watchLoad = (el: HTMLIFrameElement) => {
    el.addEventListener("load", () => {
      if (el != frame()) return;
      // Same-origin load (initial about:blank): cancel any pending retry wait.
      if (sameOrigin(el)) {
        clearRetry();
        return;
      }
      if (!spoke.has(el) && !pfBooted.has(el)) act({ type: "silent", n: swap.n });
    });
  };
  // Trap: never insert a cloned iframe with `src` still set, or set `src` before the parent has laid it out. Inside DOM
  // insertion (`replaceWith`/`before`), Blink starts navigating a cross-origin OOPIF while it still has no LayoutObject
  // (`is_display_none = true`), which can race with the parent's `is_display_none = false` IPC and leave the committed
  // page permanently blank (`body.offsetHeight == 0`, zero FCP, unclickable). Strip `src`, insert, flush parent layout
  // (`void to.offsetWidth`), attach `watchLoad`, then set `src`.
  /** Replaces `f` with a fresh clone pointing at `url` (clears any dead chrome-error:// state and spoke membership). */
  const cloneTo = (f: HTMLIFrameElement, url: string, hide: boolean) => {
    const to = f.cloneNode(false) as HTMLIFrameElement;
    to.removeAttribute("src");
    if (hide) to.style.cssText = "opacity: 0";
    f.replaceWith(to);
    void to.offsetWidth;
    watchLoad(to);
    to.src = url;
    return to;
  };
  const showFailed = () => {
    const cur = frame();
    if (!cur || swap.at != "failed") return;
    cur.style.opacity = "0";
    clearFailed();
    const note = Object.assign(document.createElement("div"), { className: "erga-frame-failed" });
    note.setAttribute("role", "alert");
    const again = Object.assign(document.createElement("button"), { type: "button", textContent: "Try again" });
    again.addEventListener("click", () => {
      clearFailed();
      act({ type: "again" });
    });
    note.append(
      Object.assign(document.createElement("p"), {
        textContent: "Erga couldn\u2019t load this page. Check your connection and try again.",
      }),
      again
    );
    document.body.append(note);
  };

  window.ergaFrames = {
    pages,
    get frame() {
      return frame()!;
    },
    from: (e) => {
      const f = frame();
      return !!e.source && !!f && e.source == f.contentWindow && e.origin == pages;
    },
    send: (m, transfer) => {
      const f = frame(),
        w = f && f.contentWindow;
      if (!w || !spoke.has(f) || sameOrigin(f)) return false;
      if (transfer?.length) w.postMessage(m, pages, transfer);
      else w.postMessage(m, pages);
      return true;
    },
    pfFetched,
    served: (path) => (served?.path == path ? served.text : null),
    pfWatch: (cb) => {
      pfWatchers.add(cb);
    },
    // The address of the page the frame shows: the document's files (meta erga-pages) and the page (meta erga-page,
    // which client/viewer/nav.ts moves as a link in the frame goes to another page).
    src: () => meta("erga-pages") + meta("erga-page").split("/").map(encodeURIComponent).join("/"),
    scale: () => {
      const f = frame(),
        w = f && f.offsetWidth;
      return f && w ? f.getBoundingClientRect().width / w || 1 : 1;
    },
    boot: (url) => {
      const f = frame();
      if (!f) return;
      lastUrl = url;
      clearFailed();
      prefetchPage(url);
      act({ type: "boot" });
      watchLoad(f);
      f.src = url;
    },
    reload: (query) => {
      unlockedVer = null;
      clearPrefetch();
      key = swap.n + "-" + Date.now().toString(36);
      lastUrl = window.ergaFrames.src() + query + (query ? "&" : "?") + "erga-keep=" + key + location.hash;
      act({ type: "reload", deep }, lastUrl);
    },
    clearDocCache: () => clearDocCache(),
    invalidateVer: () => {
      unlockedVer = null;
    },
  };
  // The page loads again with its view kept (erga-keep: page-runtime/reader/reader.ts), as frame-swap.ts says.
  let swap = initial,
    // The page's frame has entries of its own in the tab's history, as the page says when it is up.
    deep = false,
    // The frame that still shows while the new one loads, its prior inline style, and the load's key/url.
    old: HTMLIFrameElement | null = null,
    oldCss = "",
    key = "",
    lastUrl = "";
  function act(e: SwapEvent, url = lastUrl) {
    const next = step(swap, e);
    if (next.state != swap) clearRetry();
    swap = next.state;
    for (const effect of next.effects) {
      const f = frame()!;
      if (effect == "replace") {
        clearFailed();
        if (old) cloneTo(f, url, true);
        else if (deep) {
          spoke.delete(f);
          f.contentWindow!.location.replace(url);
        } else cloneTo(f, url, false);
      } else if (effect == "wait") {
        const n = swap.n;
        setTimeout(() => act({ type: "timeout", n }), WAIT_MS);
      } else if (effect == "backoff") {
        clearRetry();
        const n = swap.n;
        const delay = ms(RETRY_MS[Math.min(swap.tries, RETRY_MS.length - 1)]);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          act({ type: "retry", n });
        }, delay);
      } else if (effect == "retry") {
        clearPrefetch();
        cloneTo(f, lastUrl, true);
      } else if (effect == "abort") {
        if (old) {
          const keep = old;
          old = null;
          f.remove();
          keep.id = "frame";
          keep.style.cssText = oldCss;
          if (spoke.has(keep) && !sameOrigin(keep)) keep.contentWindow?.postMessage({ type: "erga-reload-stop" }, pages);
        }
      } else if (effect == "fail") {
        showFailed();
      } else if (effect == "mount") {
        // The frame that shows stays where it is on the screen, without its id: the styles and the scripts have the new
        // one, in the same place under it, unseen (a page with no background would show through).
        const cs = getComputedStyle(f),
          to = f.cloneNode(false) as HTMLIFrameElement,
          px = (n: number) => n + "px",
          fixed = {
            position: "fixed",
            left: px(f.offsetLeft),
            top: px(f.offsetTop),
            width: px(f.offsetWidth),
            height: px(f.offsetHeight),
            border: "0",
            display: "block",
            transform: cs.transform,
            transformOrigin: cs.transformOrigin,
            clipPath: cs.clipPath,
            zIndex: cs.zIndex,
            visibility: cs.visibility,
            transition: "none",
          };
        oldCss = f.style.cssText;
        Object.assign(f.style, fixed);
        f.removeAttribute("id");
        to.removeAttribute("src");
        to.style.cssText = "opacity: 0";
        f.before(to);
        void to.offsetWidth;
        watchLoad(to);
        to.src = url;
        old = f;
      } else if (effect == "show") {
        clearFailed();
        if (old) {
          const focused = document.activeElement == old;
          old.remove();
          old = null;
          f.style.opacity = "";
          if (focused) f.focus();
        } else {
          f.style.opacity = "";
        }
      }
    }
  }
  // Trap: the page has a process of its own, and as that process starts, the browser gives the tab's focus back to
  // this window. When the frame took the focus just before (the editor gives it the focus as it starts), the two
  // cross: the browser sends the keys to the page, and this window is left to believe that it has the focus itself,
  // with the frame as its active element. From then on the browser hears of no focus that moves in this window: a
  // press on the agent's box left the keys in the page (one editor in 30 on a slow machine). This window getting the
  // focus while the frame is its active element is that crossing: the frame takes the focus again, which tells the
  // browser where it is. (The page may be up already: it says hello before the browser's word comes here.)
  // Trap: leaving a focused cross-origin frame (clicking a control here, or calling f.blur() while the frame has real
  // focus) also fires `focus` on `window` before clearing `activeElement` from the frame. Ignore any blur/focus cycle
  // we trigger ourselves (`fixing`), and cancel the queued handoff if any blur ran before its task (`focusSeq`), or a
  // click that focuses the frame again (the pencil) traps the tab in an infinite blur/focus loop that drops keystrokes.
  let fixing = false,
    focusSeq = 0;
  addEventListener("blur", () => focusSeq++, true);
  addEventListener("focus", (e) => {
    if (fixing || e.target != window || document.activeElement != frame()) return;
    const seq = focusSeq;
    // (A task on: the browser takes no change of the focus while it tells of one.)
    setTimeout(() => {
      const f = frame();
      if (!f || focusSeq != seq || document.activeElement != f) return;
      fixing = true;
      try {
        f.blur();
        f.focus();
      } finally {
        fixing = false;
      }
    });
  });
  addEventListener("message", (e) => {
    if (e.origin == pages && e.source && typeof e.data?.type == "string" && e.data.type.startsWith("erga-pf-")) {
      const cur = frame();
      const fromCur = !!cur && e.source == cur.contentWindow;
      const fromOld = !!old && e.source == old.contentWindow;
      if (!fromCur && !fromOld) return;
      const el = fromCur ? cur! : old!;
      pfBooted.add(el);
      clearRetry();
      // (Its worker isn't active in time: parent-fetch-loader.ts. The frame loads again, as after a load that never spoke.)
      if (e.data.type == "erga-pf-retry") {
        stopWait(el);
        if (fromCur) lost(swap.n);
        return;
      }
      // A loader that waits for its worker past READY_MS (a fetch of /erga-sw.js that never got an answer): the frame
      // loads again, as after a load that never spoke. (Each boot of a loader in the frame, also after its page showed.)
      if (e.data.type == "erga-pf-boot") {
        stopWait(el);
        const n = swap.n;
        if (fromCur)
          pfWaits.set(
            el,
            setTimeout(() => {
              pfWaits.delete(el);
              if (frame() == el) lost(n);
            }, ms(READY_MS))
          );
      } else stopWait(el);
      if (e.data.type == "erga-pf-error") {
        clearPrefetch();
        if (fromCur && !old) act({ type: "settled", n: swap.n });
        return;
      }
      if (e.data.type != "erga-pf-ready") return;
      // One port for an ask (its number), however often a busy tab finds it waiting. A loader repeats its ask each
      // 250 ms until a port comes, and takes the first port: a port for each repeat closed the first one at the fifth
      // (below), and the frame loaded the loader again, for as long as the tab was busy. A page's worker asks again
      // each 2.5 s (client/inline/parent-fetch-sw.ts): each further port took the place of the one in use.
      if (typeof e.data.ask == "number") {
        if (pfAsked.get(e.source) === e.data.ask) return;
        pfAsked.set(e.source, e.data.ask);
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
      (e.source as Window).postMessage({ type: "erga-pf-port" }, pages, [ch.port2]);
      return;
    }
    if (!window.ergaFrames.from(e)) return;
    const f = frame()!;
    spoke.add(f);
    pfBooted.delete(f);
    stopWait(f);
    clearRetry();
    if (e.data?.type == "erga-hello") {
      deep = e.data.deep === true;
      // The frame has the focus, and a page came in it: the page takes it (page-runtime/reader/reader.ts). The frame took the
      // focus before the page came, and the page has a process of its own, which was not told: its document has no
      // focus, and the page's editor shows no caret. (focus() on the frame does nothing: the frame has the focus.)
      if (document.activeElement == frame()) window.ergaFrames.send({ type: "erga-focus" });
      // The new page is up: the keys are its own from now on, and the old page hands over what it holds (its editor's
      // keys typed meanwhile: page-runtime/room/frame.ts). A press goes through the old page, which still shows, to the
      // new one under it: in the old page it took the focus, and the keys after it were lost.
      if (old) {
        old.style.pointerEvents = "none";
        if (spoke.has(old)) old.contentWindow?.postMessage({ type: "erga-leave" }, pages);
        if (document.activeElement == old) frame()!.focus();
      }
      // (From now on the viewer's wait for its view runs: the old page, with its editor, stayed for as long as the load took.)
      act({ type: "up", n: swap.n });
    } else if (e.data?.type == "erga-placed" && e.data.keep === key) act({ type: "placed", n: swap.n });
    else if (e.data?.type == "erga-missing" || e.data?.type == "erga-unavailable") act({ type: "settled", n: swap.n });
  });
  window.ergaEditAddress = () => /[?&]edit(=|&|$)/.test(location.search);
  window.ergaWithEdit = (path, on) => {
    const q = location.search
      .replace(/^\?/, "")
      .split("&")
      .filter((p) => p && !/^edit(=|$)/.test(p));
    if (on) q.push("edit");
    return path + (q.length ? "?" + q.join("&") : "");
  };
}
