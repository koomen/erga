// Deep boundary checks for shared/offline.ts, client/common/frame-files.ts and client/inline/viewer-frames.ts,
// imported by dev/oracles/client/doc-files-cache-laws.ts.

import viewerFrames from "../../../client/inline/viewer-frames.ts";
import {
  badRel,
  DOC_FILES_CACHE,
  docFileCacheKey,
  docFileCachePrefix,
  keptAddress,
  PAGE_HEADER,
  PAGES_VARY,
  parentFetchLoaderCsp,
  parentFetchLoaderHtml,
  pencilAddress,
  PF_HEADER,
  VER_HEADER,
} from "../../../shared/offline.ts";

const fail = (msg: string) => msg;
const eq = (a: unknown, b: unknown) => a === b;
const flush = async (n = 14) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Covers 100% of shared/offline.ts helpers (keptAddress, pencilAddress, loader CSP/HTML, cache keys, badRel). */
export function checkOfflineSharedBoundaries(): string | null {
  if (docFileCachePrefix("https://app.example", "a/b") !== "https://app.example/__erga_doc_cache/a%2Fb/")
    return fail("docFileCachePrefix encoding");
  if (
    docFileCacheKey("https://app.example", "ada/1", "doc1", "v/1", "sub/a.css") !==
    "https://app.example/__erga_doc_cache/doc1/ada%2F1/v%2F1/sub/a.css"
  )
    return fail("docFileCacheKey encoding");

  const kept = keptAddress("https://app.example/ada/doc?erga-edit=1&foo=bar&erga-keep=9#top");
  if (kept !== "https://app.example/ada/doc?foo=bar&erga-page=") return fail(`keptAddress: ${kept}`);
  const withEdit = pencilAddress(kept);
  if (withEdit !== "https://app.example/ada/doc?foo=bar&edit=&erga-page=") return fail(`pencilAddress add: ${withEdit}`);
  const withoutEdit = pencilAddress(withEdit);
  if (withoutEdit !== "https://app.example/ada/doc?foo=bar&erga-page=") return fail(`pencilAddress remove: ${withoutEdit}`);

  const csp = parentFetchLoaderCsp("ABC123", "https://app.example");
  if (
    csp !==
    "default-src 'none'; script-src 'sha256-ABC123'; style-src 'unsafe-inline'; worker-src 'self'; frame-ancestors https://app.example"
  )
    return fail(`parentFetchLoaderCsp: ${csp}`);
  const html = parentFetchLoaderHtml("boot()");
  if (!html.startsWith("<!doctype html>") || !html.endsWith("<script>boot()</script>") || !html.includes("<title>Erga</title>"))
    return fail("parentFetchLoaderHtml");
  if (PAGES_VARY !== "Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker") return fail("PAGES_VARY");

  for (const ok of ["", "index.html", "dir/sub/file..name.png", ".hidden", "a/b-c_1.css"]) {
    if (badRel(ok)) return fail(`badRel should allow ${JSON.stringify(ok)}`);
  }
  for (const bad of [
    "..",
    ".",
    "a/../b",
    "a/./b",
    "a\\b",
    "a\x00b",
    "a\x1fb",
    "a\x7fb",
    "%2e%2e/a",
    "a/%2e/b",
    "a%5cb",
    "a%00b",
    "a%1fb",
    "a%7fb",
    "%ZZ",
  ]) {
    if (!badRel(bad)) return fail(`badRel should reject ${JSON.stringify(bad)}`);
  }
  return null;
}

/** Covers viewer-frames.ts and frame-files.ts: edit helpers, src/scale/from/send, serveParentFetch routes/headers/streaming/cancel/prefetch/ports, frame swap & focus. */
export async function checkViewerFramesBoundaries(): Promise<string | null> {
  const keys = [
    "window",
    "document",
    "location",
    "addEventListener",
    "fetch",
    "caches",
    "indexedDB",
    "navigator",
    "getComputedStyle",
    "setTimeout",
    "clearTimeout",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const bounded = <T>(p: Promise<T>, label: string, ms = 150): Promise<T> =>
    new Promise((resolve, reject) => {
      const t = realSetTimeout(() => reject(new Error(`${label} timed out`)), ms);
      p.then(
        (v) => {
          realClearTimeout(t);
          resolve(v);
        },
        (e) => {
          realClearTimeout(t);
          reject(e);
        }
      );
    });

  const APP = "https://erga.example";
  const PAGES = "https://abcd1234-ada.pages.example";
  const winListeners = new Map<string, ((e: any) => void)[]>();
  const postedToFrame: { msg: any; origin: string; transfer?: Transferable[] }[] = [];
  const postedToOld: { msg: any; origin: string }[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let tSeq = 1;
  let activeEl: any = null;
  let frameSameOrigin = false;
  let frameRectW = 300;
  let frameOffsetW = 200;
  const state = {
    replacedUrl: null as string | null,
    idleBye: 0,
    busyBye: 0,
    cancelAborted: false,
  };
  let failedAlert: any = null;
  let idbThrows = false;

  const cacheStore = new Map<string, Map<string, Response>>();
  const ensureBucket = (name: string) => {
    let b = cacheStore.get(name);
    if (!b) cacheStore.set(name, (b = new Map()));
    return b;
  };
  const openBucket = (name: string) => {
    const b = ensureBucket(name);
    return {
      match: async (k: string | Request) => b.get(typeof k === "string" ? k : k.url)?.clone(),
      put: async (k: string | Request, r: Response) => void b.set(typeof k === "string" ? k : k.url, r),
      keys: async () => [...b.keys()].map((u) => new Request(u)),
      delete: async (k: string | Request) => b.delete(typeof k === "string" ? k : k.url),
    };
  };

  const makeFrame = (id = "frame"): any => {
    const ls = new Map<string, (() => void)[]>();
    let blurCount = 0;
    let focusCount = 0;
    let blurThrows = false;
    const f: any = {
      id,
      src: "",
      offsetLeft: 10,
      offsetTop: 20,
      get offsetWidth() {
        return frameOffsetW;
      },
      offsetHeight: 400,
      style: { cssText: "border:1px", opacity: "" },
      contentWindow: {
        get location() {
          if (!frameSameOrigin) throw new Error("cross-origin");
          return {
            href: "about:blank",
            replace: (u: string) => {
              state.replacedUrl = u;
            },
          };
        },
        postMessage: (msg: any, origin: string, transfer?: Transferable[]) => {
          if (f.id === "frame") postedToFrame.push({ msg, origin, transfer });
          else postedToOld.push({ msg, origin });
        },
      },
      getBoundingClientRect: () => ({ width: frameRectW }),
      addEventListener: (t: string, fn: () => void) => ls.set(t, [...(ls.get(t) ?? []), fn]),
      dispatchLoad: () => {
        for (const fn of [...(ls.get("load") ?? [])]) fn();
      },
      removeAttribute: (a: string) => {
        if (a === "id") f.id = "";
        if (a === "src") {
          f.srcRemoved = true;
          f.src = "";
        }
      },
      cloneNode: (deep?: boolean) => {
        const c = makeFrame(f.id);
        c.clonedDeep = deep;
        return c;
      },
      replaceWith: (next: any) => {
        currentFrame = next;
      },
      before: (next: any) => {
        currentFrame = next;
      },
      remove: () => {
        f.removed = true;
      },
      focus: () => {
        focusCount++;
        activeEl = f;
      },
      blur: () => {
        blurCount++;
        if (blurThrows) throw new Error("blur fail");
      },
      setBlurThrows: (v: boolean) => {
        blurThrows = v;
      },
      getFocusCount: () => focusCount,
      getBlurCount: () => blurCount,
    };
    return f;
  };

  let currentFrame: any = makeFrame("frame");
  let locSearch = "?foo=1&user=ada%201";
  const locHash = "#h1";
  let hasSwController = false;
  const fetchCalls: { url: string; init?: RequestInit }[] = [];
  let nextFetch: (url: string, init?: RequestInit) => Promise<Response> = async () => new Response("ok");

  const metaMap: Record<string, string> = {
    "erga-doc": "abcd1234",
    "erga-person": "alice",
    "erga-pages": `${PAGES}/ada/doc`, // no trailing slash: tests pagesPrefix() adding "/"
    "erga-page": "sub/a b.html",
  };

  const doc = {
    get activeElement() {
      return activeEl;
    },
    getElementById: (id: string) => (id === "frame" ? currentFrame : null),
    querySelector: (sel: string) => {
      if (sel === ".erga-frame-failed") return failedAlert;
      const m = /^meta\[name="([^"]+)"\]$/.exec(sel);
      if (m && m[1]! in metaMap) return { content: metaMap[m[1]!] };
      return null;
    },
    createElement: (tag: string) => {
      const attrs = new Map<string, string>();
      const ls = new Map<string, (() => void)[]>();
      const kids: any[] = [];
      const el: any = {
        tag,
        className: "",
        textContent: "",
        children: kids,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        addEventListener: (t: string, fn: () => void) => ls.set(t, [...(ls.get(t) ?? []), fn]),
        click: () => {
          for (const fn of [...(ls.get("click") ?? [])]) fn();
        },
        append: (...ns: any[]) => kids.push(...ns),
        remove: () => {
          if (failedAlert === el) failedAlert = null;
        },
      };
      return el;
    },
    body: {
      append: (el: any) => {
        if (el.className === "erga-frame-failed") failedAlert = el;
      },
    },
  };

  const win: any = {};
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", {
    value: {
      origin: APP,
      href: `${APP}/ada/doc${locSearch}${locHash}`,
      get search() {
        return locSearch;
      },
      get hash() {
        return locHash;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (t: string, fn: (e: any) => void) => winListeners.set(t, [...(winListeners.get(t) ?? []), fn]),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      serviceWorker: {
        get controller() {
          return hasSwController ? {} : null;
        },
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    value: () => ({ transform: "scale(1)", transformOrigin: "0 0", clipPath: "inset(0)", zIndex: "2", visibility: "visible" }),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    value: (fn: () => void, ms = 0) => {
      const id = tSeq++;
      timers.set(id, { fn, ms });
      return id;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (id: number) => void timers.delete(id),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "caches", {
    value: {
      keys: async () => [...cacheStore.keys()],
      match: async (k: string | Request, o?: { cacheName?: string }) =>
        cacheStore
          .get(o?.cacheName ?? DOC_FILES_CACHE)
          ?.get(typeof k === "string" ? k : k.url)
          ?.clone(),
      open: async (name: string) => openBucket(name),
      delete: async (name: string) => cacheStore.delete(name),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "indexedDB", {
    value: {
      databases: async () => {
        if (idbThrows) throw new Error("idb unavailable");
        return [];
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init });
      return nextFetch(url, init);
    },
    configurable: true,
    writable: true,
  });

  const emitWin = (t: string, e: any = {}) => {
    for (const fn of [...(winListeners.get(t) ?? [])]) fn(e);
  };
  const drainTimers = () => {
    for (const [id, t] of [...timers]) {
      timers.delete(id);
      t.fn();
    }
  };

  try {
    viewerFrames(PAGES);
    const api = win.ergaFrames;

    // 1. ergaEditAddress, ergaWithEdit, src, scale, from, send
    if (win.ergaEditAddress() !== false) return fail("ergaEditAddress false");
    if (win.ergaWithEdit("/ada/doc", true) !== "/ada/doc?foo=1&user=ada%201&edit") return fail("ergaWithEdit add");
    locSearch = "?foo=1&edit=1&bar=2";
    if (win.ergaEditAddress() !== true) return fail("ergaEditAddress true");
    if (win.ergaWithEdit("/ada/doc", false) !== "/ada/doc?foo=1&bar=2") return fail("ergaWithEdit remove");
    locSearch = "?edit";
    if (win.ergaWithEdit("/ada/doc", false) !== "/ada/doc") return fail("ergaWithEdit empty query");
    locSearch = "?foo=1&user=ada%201";

    if (api.frame !== currentFrame) return fail("api.frame getter");
    metaMap["erga-pages"] = `${PAGES}/ada/doc/`;
    if (api.src() !== `${PAGES}/ada/doc/sub/a%20b.html`) return fail(`src(): ${api.src()}`);
    if (api.scale() !== 1.5) return fail(`scale(): ${api.scale()}`);
    frameRectW = 0;
    if (api.scale() !== 1) return fail("scale zero rect -> 1");
    frameOffsetW = 0;
    if (api.scale() !== 1) return fail("scale zero offsetWidth -> 1");
    frameOffsetW = 200;
    frameRectW = 200;

    if (!api.from({ source: currentFrame.contentWindow, origin: PAGES })) return fail("from matching");
    if (api.from({ source: currentFrame.contentWindow, origin: "https://evil.example" })) return fail("from wrong origin");
    if (api.from({ source: null, origin: PAGES })) return fail("from null source");
    if (api.send({ type: "x" }) !== false) return fail("send before spoke must return false");

    // 2. clearDocCache preserves OTHER docs and deletes only this doc's entries
    const otherDocKey = docFileCacheKey(APP, "alice", "otherdoc", "v1", "a.css");
    const thisDocKey = docFileCacheKey(APP, "alice", "abcd1234", "v1", "a.css");
    ensureBucket(DOC_FILES_CACHE).set(otherDocKey, new Response("other"));
    ensureBucket(DOC_FILES_CACHE).set(thisDocKey, new Response("this"));
    await api.clearDocCache();
    if (!ensureBucket(DOC_FILES_CACHE).has(otherDocKey) || ensureBucket(DOC_FILES_CACHE).has(thisDocKey))
      return fail("clearDocCache must keep other docId entries and drop only this docId");

    // 3. pfWatch (including throwing watcher) + boot() prefetch + uncontrolled notePf + pagesPrefix no-slash
    const watched: { url: string; page: boolean; unc?: boolean }[] = [];
    api.pfWatch(() => {
      throw new Error("watcher crash");
    });
    api.pfWatch((item: { url: string; page: boolean }, unc?: boolean) => watched.push({ ...item, unc }));
    metaMap["erga-pages"] = `${PAGES}/ada/doc`;
    nextFetch = async () =>
      new Response("<h1>prefetched</h1>", {
        status: 200,
        headers: { "content-type": "text/html", "x-erga-frame-csp": `frame-ancestors ${APP}`, [VER_HEADER]: "v1" },
      });
    // boot() with erga-v= or wrong prefix does not prefetch, then valid boot() prefetches (GET, same-origin, no-cache)
    api.boot(`${PAGES}/ada/doc/index.html?erga-v=1`);
    api.boot(`${PAGES}/other/doc/index.html`);
    if (fetchCalls.length !== 0) return fail("boot with ?erga-v= or wrong prefix must not prefetch");
    api.boot(`${PAGES}/ada/doc/index.html`);
    const bootInit = fetchCalls[0]?.init;
    if (
      !eq(fetchCalls.length, 1) ||
      fetchCalls[0]!.url !== `${APP}/d/abcd1234/files/index.html?user=ada%201` ||
      bootInit?.method !== "GET" ||
      bootInit?.credentials !== "same-origin" ||
      bootInit?.cache !== "no-cache" ||
      !eq(watched.length, 1) ||
      watched[0]!.unc !== true
    )
      return fail("boot prefetch & uncontrolled notePf");
    // Second boot() aborts first prefetch and starts a new one; when controlled (hasSwController=true), boot does NOT eagerly call notePf
    const firstSignal = fetchCalls[0]!.init?.signal;
    hasSwController = true;
    api.boot(`${PAGES}/ada/doc/index.html`);
    if (!firstSignal?.aborted || !eq(fetchCalls.length, 2) || !eq(watched.length, 1))
      return fail("second boot aborts & controlled skips eager notePf");
    hasSwController = false;
    metaMap["erga-pages"] = `${PAGES}/ada/doc/`;

    const openPort = async (srcWin = currentFrame.contentWindow): Promise<MessagePort> => {
      const before = postedToFrame.length;
      emitWin("message", { origin: PAGES, source: srcWin, data: { type: "erga-pf-ready" } });
      await flush();
      const sent = postedToFrame[before];
      if (!sent || sent.msg.type !== "erga-pf-port" || !sent.transfer?.[0]) throw new Error("no erga-pf-port");
      return sent.transfer[0] as MessagePort;
    };
    const port = await openPort();
    const ask = (msg: Record<string, unknown>, id: number, p: MessagePort = port): Promise<any> =>
      bounded(
        new Promise((resolve) => {
          const msgs: any[] = [];
          p.onmessage = (ev) => {
            if (ev.data?.type === "erga-pf-ack") return;
            msgs.push(ev.data);
            if (ev.data?.type === "erga-pf-end" || ev.data?.type === "erga-pf-err" || (ev.data?.id === id && !ev.data?.type))
              resolve(msgs.length === 1 ? msgs[0] : msgs);
            else if (ev.data?.type === "erga-pf-chunk") p.postMessage({ type: "erga-pf-pull", id });
          };
          p.postMessage({ type: "erga-pf-fetch", id, ...msg });
        }),
        `ask(${id})`
      );

    // Consuming prefetched page uses 0 extra fetches (and sends PF_HEADER, PAGE_HEADER, VER_HEADER)
    const rPref = await ask({ path: "/ada/doc/index.html", method: "GET", navigate: true }, 1);
    const prefHdrs = fetchCalls[1]!.init?.headers as Record<string, string>;
    if (
      rPref.status !== 200 ||
      !eq(fetchCalls.length, 2) ||
      prefHdrs[PF_HEADER] !== "1" ||
      prefHdrs[PAGE_HEADER] !== "1" ||
      prefHdrs[VER_HEADER] !== "1"
    )
      return fail("prefetch hit & headers");
    hasSwController = true;

    // 4. serveParentFetch routes, guards, fail statusText/headers/body, redirects, headers, content-encoding, subarray toBuf, multi-chunk, exact 256 KiB vs 256 KiB+1, cancel
    const checkFail = (r: any, st: number, txt: string) =>
      r.status === st &&
      r.statusText === txt &&
      r.headers?.[0]?.[0] === "content-type" &&
      r.headers?.[0]?.[1] === "text/plain; charset=utf-8" &&
      new TextDecoder().decode(r.body) === txt;
    if (!checkFail(await ask({ path: "/ada/doc/a.css", method: "POST" }, 2), 405, "Method not allowed")) return fail("pf POST 405");
    if (!checkFail(await ask({ path: 123, method: "GET" }, 3), 400, "Bad request")) return fail("pf non-string path 400");
    if (!checkFail(await ask({ path: "/_erga/../x", method: "GET" }, 4), 403, "Forbidden")) return fail("pf /_erga traversal 403");
    if (!checkFail(await ask({ path: "/erga/..\\x", method: "GET" }, 5), 403, "Forbidden")) return fail("pf /erga traversal 403");
    if (!checkFail(await ask({ path: "/bob/other/a.css", method: "GET" }, 6), 404, "Not found")) return fail("pf wrong prefix 404");
    if (!checkFail(await ask({ path: "/ada/doc/../x", method: "GET" }, 7), 403, "Forbidden")) return fail("pf doc traversal 403");
    if ((await ask({ path: "/ada/doc", method: "GET" }, 8)).redirect !== "/ada/doc/") return fail("pf bare prefix redirect");

    // Subarray chunk (byteOffset > 0) tests toBuf slice branch!
    nextFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            const big = new Uint8Array([9, 9, 65, 66, 67, 9]);
            c.enqueue(big.subarray(2, 5));
            c.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/javascript",
            "content-encoding": "gzip",
            "content-length": "99",
            "x-erga-frame-csp": "sandbox",
          },
        }
      );
    const rErga = await ask({ path: "/_erga/main.js", method: "GET" }, 9);
    const ergaHdrs = Object.fromEntries(rErga.headers);
    if (
      fetchCalls.at(-1)!.init?.cache !== "force-cache" ||
      "content-length" in ergaHdrs ||
      ergaHdrs["content-security-policy"] !== "sandbox" ||
      new TextDecoder().decode(rErga.body) !== "ABC"
    )
      return fail("pf /_erga force-cache, gzip strips content-length & subarray toBuf");

    // Multi-chunk + empty-chunk non-streaming response + content-length kept when NOT gzipped
    nextFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(0));
            c.enqueue(new TextEncoder().encode("hi "));
            c.enqueue(new TextEncoder().encode("there"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/css", "content-length": "8", etag: '"e"' } }
      );
    const rMulti = await ask({ path: "/erga/erga.css", method: "GET" }, 10);
    if (
      fetchCalls.at(-1)!.init?.cache !== "default" ||
      Object.fromEntries(rMulti.headers)["content-length"] !== "8" ||
      new TextDecoder().decode(rMulti.body) !== "hi there"
    )
      return fail("pf /erga multi-chunk & non-gzip content-length");

    // Exact 256 KiB stays buffered (NOT streaming); 256 KiB + 1 switches to streaming!
    nextFetch = async () => new Response(new Uint8Array(256 * 1024).fill(7), { status: 200 });
    const rExact = await ask({ path: "/ada/doc/exact256.bin", method: "GET" }, 11);
    if (Array.isArray(rExact) || rExact.body?.byteLength !== 256 * 1024) return fail("exact 256KiB stays buffered");

    // erga-v reload sets x-erga-reload and clears unused prefetch; Range sets Range & no-store
    api.boot(`${PAGES}/ada/doc/index.html`);
    const prefSig2 = fetchCalls.at(-1)!.init?.signal;
    await ask({ path: "/ada/doc/index.html", search: "?erga-v=2", method: "GET", navigate: true }, 12);
    const reloadHdrs = (fetchCalls.at(-1)!.init?.headers ?? {}) as Record<string, string>;
    if (!prefSig2?.aborted || reloadHdrs["x-erga-reload"] !== "1") return fail("pf x-erga-reload clears prefetch");

    await ask({ path: "/ada/doc/a.bin", method: "GET", range: "bytes=0-10" }, 13);
    const rangeHdrs = (fetchCalls.at(-1)!.init?.headers ?? {}) as Record<string, string>;
    if (rangeHdrs.Range !== "bytes=0-10" || fetchCalls.at(-1)!.init?.cache !== "no-store") return fail("pf Range header & no-store");

    // isSignedOut catch branch when indexedDB.databases() throws -> still serves cleanly
    idbThrows = true;
    nextFetch = async () => new Response("ok", { status: 200, headers: { [VER_HEADER]: "v1" } });
    if ((await ask({ path: "/ada/doc/idb.css", method: "GET" }, 14)).status !== 200) return fail("idb throw fallback");
    idbThrows = false;

    // x-erga-redirect, 204/304 noBody, 500 on page clears pfBooted, fetch throw -> 502
    nextFetch = async () => new Response(null, { status: 204, headers: { "x-erga-redirect": "sub/index.html" } });
    if ((await ask({ path: "/ada/doc/sub", method: "GET" }, 15)).redirect !== "sub/index.html") return fail("pf x-erga-redirect");
    nextFetch = async () => new Response(null, { status: 304, headers: { etag: '"e1"' } });
    const r304 = await ask({ path: "/ada/doc/a.css", method: "GET" }, 16);
    if (r304.status !== 304 || r304.body !== null) return fail("pf 304 noBody");
    nextFetch = async () => new Response(null, { status: 204 });
    const r204 = await ask({ path: "/ada/doc/empty", method: "GET" }, 17);
    if (r204.status !== 204 || r204.body !== null) return fail("pf 204 noBody");
    // HEAD returns noBody, does NOT call notePf, and does NOT set VER_HEADER; empty search/range stay default; non-doc bypass stays force-cache!
    const pfLenBeforeHead = api.pfFetched.length;
    nextFetch = async () => new Response("ignored", { status: 200, headers: { "content-type": "text/css" } });
    const rHead = await ask({ path: "/ada/doc/head.css", method: "HEAD", range: "", search: "" }, 120);
    const headHdrs = (fetchCalls.at(-1)!.init?.headers ?? {}) as Record<string, string>;
    if (rHead.body !== null || api.pfFetched.length !== pfLenBeforeHead || VER_HEADER in headHdrs || "Range" in headHdrs)
      return fail("HEAD skips body/notePf/ver/empty-range");
    await ask({ path: "/_erga/main.js", method: "GET", bypass: true }, 121);
    if (fetchCalls.at(-1)!.init?.cache !== "force-cache") return fail("non-doc /_erga ignores bypass");
    // Same URL as subresource vs page produces distinct notePf keys (`page ? 1 : 0`), while duplicate subresource dedupes!
    const pfBeforeSame = api.pfFetched.length;
    await ask({ path: "/ada/doc/dup.html", method: "GET" }, 122);
    await ask({ path: "/ada/doc/dup.html", method: "GET" }, 123);
    await ask({ path: "/ada/doc/dup.html", method: "GET", navigate: true, search: "?x=1" }, 124);
    const dupReloadHdrs = (fetchCalls.at(-1)!.init?.headers ?? {}) as Record<string, string>;
    if (api.pfFetched.length !== pfBeforeSame + 2 || "x-erga-reload" in dupReloadHdrs)
      return fail("notePf dedupe & page-vs-sub distinctness & non-erga-v search");

    // 500 on page clears pfBooted so subsequent silent load schedules retry!
    nextFetch = async () => new Response("err", { status: 500 });
    if ((await ask({ path: "/ada/doc/index.html", method: "GET", pageHeader: true }, 18)).status !== 500) return fail("pf page 500");
    timers.clear();
    currentFrame.dispatchLoad();
    if (timers.size === 0) return fail("500 page must clear pfBooted so watchLoad schedules backoff");
    timers.clear();
    nextFetch = async () => {
      throw new Error("net down");
    };
    if (!checkFail(await ask({ path: "/ada/doc/index.html", method: "GET", navigate: true }, 19), 502, "Parent fetch failed"))
      return fail("pf page throw 502");

    // Streaming > 256 KiB (1x300 KiB + 5x1 KiB = 6 chunks > STREAM_CREDITS=4: exercises backpressure & erga-pf-pull!)
    nextFetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(300 * 1024).fill(1));
            for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(1024).fill(i + 2));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/octet-stream" } }
      );
    const streamMsgs = await ask({ path: "/ada/doc/big.bin", method: "GET" }, 20);
    if (
      !Array.isArray(streamMsgs) ||
      streamMsgs[0]?.type !== "erga-pf-head" ||
      streamMsgs.at(-1)?.type !== "erga-pf-end" ||
      streamMsgs.filter((m: any) => m.type === "erga-pf-chunk").length !== 6
    )
      return fail("pf streaming >256KiB with pull backpressure");

    // Mid-stream error -> erga-pf-err (pull emits first >256KiB chunk so streaming=true, then errors on second pull)
    nextFetch = async () => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(new Uint8Array(300 * 1024));
            } else {
              c.error(new Error("cut"));
            }
          },
        }),
        { status: 200, headers: { "content-type": "application/octet-stream" } }
      );
    };
    const errStream = await ask({ path: "/ada/doc/cut.bin", method: "GET" }, 21);
    if (!Array.isArray(errStream) || errStream.at(-1)?.type !== "erga-pf-err") return fail("pf mid-stream error -> erga-pf-err");

    // Cancel an active stalled stream via erga-pf-cancel + idle-vs-busy port eviction!
    let resolveAbort!: () => void;
    const abortP = new Promise<void>((r) => {
      resolveAbort = r;
    });
    nextFetch = async (_u, init) => {
      init?.signal?.addEventListener("abort", () => {
        state.cancelAborted = true;
        resolveAbort();
      });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(300 * 1024));
            for (let i = 0; i < 6; i++) c.enqueue(new Uint8Array(1024));
          },
        }),
        { status: 200 }
      );
    };
    // Put busyPort FIRST in pfPorts (close initial `port` via erga-pf-bye first!), then open idlePort SECOND -> 5th port MUST evict idlePort (NOT busyPort!)
    let portEchoBye = 0;
    port.onmessage = (ev) => {
      if (ev.data?.type === "erga-pf-bye") portEchoBye++;
    };
    port.postMessage(null);
    port.postMessage({ type: "erga-pf-fetch" });
    port.postMessage({ type: "erga-pf-pull", id: 9999 });
    port.postMessage({ type: "erga-pf-bye" });
    const busyPort = await openPort();
    const idlePort = await openPort();
    // Roundtrip on idlePort ensures port's erga-pf-bye finished before we start busyPort
    await ask({ path: "/ada/doc/a.css", method: "POST" }, 98, idlePort);
    if (portEchoBye !== 0) return fail("client erga-pf-bye must not echo bye back");
    port.close();

    let resolveStalled!: () => void;
    const stalledP = new Promise<void>((r) => {
      resolveStalled = r;
    });
    let busyChunks = 0;
    busyPort.onmessage = (ev) => {
      if (ev.data?.type === "erga-pf-chunk") {
        busyChunks++;
        if (busyChunks === 4) resolveStalled();
      } else if (ev.data?.type === "erga-pf-bye") state.busyBye++;
    };
    busyPort.postMessage({ type: "erga-pf-fetch", id: 99, path: "/ada/doc/stall.bin", method: "GET" });
    await bounded(stalledP, "stalledP");
    // Open ports up to eviction: idlePort (2nd) MUST be evicted BEFORE busyPort (1st)!
    let resolveIdleBye!: () => void;
    const idleByeP = new Promise<void>((r) => {
      resolveIdleBye = r;
    });
    idlePort.onmessage = (ev) => {
      if (ev.data?.type === "erga-pf-bye") {
        state.idleBye++;
        resolveIdleBye();
      }
    };
    const p3 = await openPort();
    const p4 = await openPort();
    const p5 = await openPort();
    await bounded(idleByeP, "idleByeP");
    if (state.idleBye !== 1 || state.busyBye !== 0) return fail(`idle-before-busy eviction: idle=${state.idleBye} busy=${state.busyBye}`);
    busyPort.postMessage({ type: "erga-pf-cancel", id: 99 });
    await bounded(abortP, "abortP");
    if (!state.cancelAborted) return fail("erga-pf-cancel must abort stalled stream");
    busyPort.postMessage({ type: "erga-pf-bye" });
    await ask({ path: "/ada/doc/a.css", method: "POST" }, 100, p5);
    busyPort.close();
    idlePort.close();
    // Keep p3 open to verify pagehide sends erga-pf-bye (notify=true)!
    let resolveHideBye!: () => void;
    const hideByeP = new Promise<void>((r) => {
      resolveHideBye = r;
    });
    p3.onmessage = (ev) => {
      if (ev.data?.type === "erga-pf-bye") resolveHideBye();
    };
    p4.close();
    p5.close();

    // 5. erga-pf-error from cur clears prefetch & settles opacity; erga-hello (active vs inactive), transfer vs no-transfer, focus crossing guards
    currentFrame.style.opacity = "0";
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-pf-error" } });
    if (currentFrame.style.opacity !== "") return fail("erga-pf-error from cur settles and clears opacity");
    activeEl = null;
    const beforeHelloMsgs = postedToFrame.length;
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-hello", deep: false } });
    if (postedToFrame.slice(beforeHelloMsgs).some((p) => p.msg.type === "erga-focus"))
      return fail("erga-hello inactive must not send focus");
    activeEl = currentFrame;
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-hello", deep: false } });
    if (!postedToFrame.some((p) => p.msg.type === "erga-focus")) return fail("erga-hello sends erga-focus when active");
    if (api.send({ type: "ping" }) !== true || postedToFrame.at(-1)!.transfer !== undefined) return fail("send without transfer");
    frameSameOrigin = true;
    if (api.send({ type: "blocked" }) !== false) return fail("send blocked when sameOrigin");
    frameSameOrigin = false;
    const ab = new ArrayBuffer(4);
    if (api.send({ type: "buf" }, [ab]) !== true || postedToFrame.at(-1)!.transfer?.length !== 1) return fail("send with transfer");

    // Focus crossing guards: wrong target / wrong activeElement ignored; blur cancels pending fix; without blur runs blur()+focus()
    const blur0 = currentFrame.getBlurCount();
    emitWin("focus", { target: {} });
    activeEl = null;
    emitWin("focus", { target: win });
    drainTimers();
    if (currentFrame.getBlurCount() !== blur0) return fail("focus guard ignores wrong target/activeElement");
    activeEl = currentFrame;
    emitWin("focus", { target: win });
    emitWin("blur");
    drainTimers();
    if (currentFrame.getBlurCount() !== blur0) return fail("blur cancels pending focus crossing");
    emitWin("focus", { target: win });
    drainTimers();
    if (currentFrame.getBlurCount() !== blur0 + 1) return fail("focus crossing fix");
    currentFrame.setBlurThrows(true);
    emitWin("focus", { target: win });
    try {
      drainTimers();
    } catch {}
    currentFrame.setBlurThrows(false);
    emitWin("focus", { target: win });
    drainTimers();
    if (currentFrame.getBlurCount() !== blur0 + 3) return fail("fixing reset after blur throw");

    // 6. Reload -> mount styles & shallow clone + src removal -> stale oldFrame load ignored -> silent retries exhausted -> abort restores old frame & sends erga-reload-stop
    const keepOld = currentFrame;
    api.reload("?edit");
    if (
      currentFrame === keepOld ||
      keepOld.id !== "" ||
      keepOld.style.position !== "fixed" ||
      keepOld.style.left !== "10px" ||
      keepOld.style.top !== "20px" ||
      keepOld.style.width !== "200px" ||
      keepOld.style.height !== "400px" ||
      keepOld.style.border !== "0" ||
      keepOld.style.display !== "block" ||
      keepOld.style.transition !== "none" ||
      currentFrame.style.cssText !== "opacity: 0" ||
      currentFrame.clonedDeep !== false ||
      !currentFrame.srcRemoved ||
      !/&erga-keep=\d+-/.test(currentFrame.src)
    )
      return fail("reload mount styles, clone & &erga-keep=");
    timers.clear();
    keepOld.dispatchLoad(); // stale non-current frame load must be ignored
    if (timers.size !== 0) return fail("stale frame load must not trigger silent");
    for (let i = 0; i < 4; i++) {
      currentFrame.dispatchLoad();
      drainTimers();
    }
    if (keepOld.id !== "frame" || keepOld.style.cssText !== "border:1px" || !postedToFrame.some((p) => p.msg.type === "erga-reload-stop"))
      return fail("reload abort restores old id/css and sends erga-reload-stop");
    currentFrame = keepOld;

    // Reload -> second reload while loading (replace with old, hide=true) -> erga-hello (inactive old does NOT focus new) -> wrong keep ignored -> WAIT_MS timeout shows new frame
    activeEl = null;
    api.reload("?a=1");
    const midFrame = currentFrame;
    api.reload("?a=2");
    if (currentFrame === midFrame || currentFrame.style.cssText !== "opacity: 0") return fail("reload while loading replaces hidden frame");
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-hello", deep: false } });
    if (!postedToOld.some((p) => p.msg.type === "erga-leave") || currentFrame.getFocusCount() !== 0)
      return fail("reload hello sends erga-leave without stealing focus when old inactive");
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-placed", keep: "wrong" } });
    if (keepOld.removed) return fail("erga-placed with wrong keep must not swap");
    drainTimers(); // WAIT_MS timeout -> show swaps new frame in
    if (!keepOld.removed || currentFrame.style.opacity !== "" || currentFrame.getFocusCount() !== 0)
      return fail("placing timeout shows new frame without spurious focus");

    // Third reload (empty query -> ?erga-keep=) -> erga-placed with matching keep swaps and focuses new frame if old was focused
    const old2 = currentFrame;
    activeEl = old2;
    api.reload("");
    const newFrame = currentFrame;
    const keepMatch2 = /\?erga-keep=([^&#]+)/.exec(newFrame.src);
    if (!keepMatch2) return fail("reload ?erga-keep= missing");
    emitWin("message", { origin: PAGES, source: newFrame.contentWindow, data: { type: "erga-hello", deep: true } });
    emitWin("message", { origin: PAGES, source: newFrame.contentWindow, data: { type: "erga-placed", keep: keepMatch2[1] } });
    if (!old2.removed || newFrame.style.opacity !== "" || newFrame.getFocusCount() < 1)
      return fail("erga-placed swaps, removes old & transfers focus");

    // deep=true reload uses location.replace when sameOrigin; erga-unavailable settles!
    frameSameOrigin = true;
    state.replacedUrl = null;
    api.reload("?v=2");
    const ru = state.replacedUrl as string | null;
    if (!ru || !ru.includes("erga-keep=")) return fail("deep reload uses location.replace");
    currentFrame.dispatchLoad(); // same-origin load clears retry
    frameSameOrigin = false;
    currentFrame.style.opacity = "0";
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-unavailable" } });
    if (currentFrame.style.opacity !== "") return fail("erga-unavailable settles booting");

    // erga-missing settles; silent load errors on a fresh boot -> backoff -> retry -> fail -> Try again
    emitWin("message", { origin: PAGES, source: currentFrame.contentWindow, data: { type: "erga-missing" } });
    currentFrame = makeFrame("frame");
    api.boot(`${PAGES}/ada/doc/index.html`);
    for (let i = 0; i < 8; i++) {
      currentFrame.dispatchLoad();
      drainTimers();
      if (failedAlert) break;
    }
    const pEl = failedAlert?.children.find((c: any) => c.tag === "p");
    const btn = failedAlert?.children.find((c: any) => c.tag === "button");
    if (
      !failedAlert ||
      failedAlert.tag !== "div" ||
      failedAlert.getAttribute("role") !== "alert" ||
      currentFrame.style.opacity !== "0" ||
      !pEl?.textContent?.includes("Erga couldn") ||
      btn?.textContent !== "Try again"
    )
      return fail("silent load errors must show .erga-frame-failed alert");
    btn.click();
    if (failedAlert !== null || currentFrame.style.cssText !== "opacity: 0") return fail("Try again button clears alert & clones hidden");

    // pagehide closes ports with erga-pf-bye & aborts prefetch
    emitWin("pagehide");
    await bounded(hideByeP, "hideByeP");
    p3.close();
  } finally {
    for (const k of keys) {
      const d = saved[k];
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
  return null;
}
