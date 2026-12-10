// Protocol oracle for client/inline/viewer-frames.ts:
//   - serveParentFetch: method/path/docId validation (405/400/403/404), /_erga/ & /erga/ cache modes, bare prefix redirect,
//     user query forwarding, x-erga-redirect, content-encoding stripping content-length, x-erga-frame-csp -> CSP mapping,
//     HEAD/204/304 null body, Range no-store & pfFetched skip, toBuf view slicing, multi-chunk merge, prefetch abort on mismatch,
//     notePf dedup & 200-item cap, >256KiB streaming with STREAM_CREDITS=4 backpressure, erga-pf-pull, erga-pf-cancel,
//     erga-pf-err & 502 error paths, port origin/source validation, 4-port idle-first eviction, erga-pf-bye, and pagehide cleanup.
//   - Frame swap & shell API: from/send/src/scale/ergaEditAddress/ergaWithEdit, watchLoad silent-error retry backoff & fail alert
//     with "Try again", erga-pf-error/erga-missing/erga-unavailable, reload mount/erga-leave/erga-placed/abort/erga-reload-stop,
//     deep location.replace, and focus-crossing handoff with fixing & focusSeq loop guards.
// Imported by dev/oracles/client/client-parent-fetch-offline.oracle.test.ts.
//
// Below the standard: 59% of the faults planted in client/inline/viewer-frames.ts are caught (436 of 728).

import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { PF_HEADER } from "../../../shared/offline.ts";
import { defineOracle, pass, violation } from "../index.ts";

const APP = "https://erga.example";
const PAGES = "https://abcd1234-ada.pages.example";

type ViewerFramesScenario = "parentFetchStreamingAndPorts" | "frameSwapRetryFocusAndHelpers";

const ENV_KEYS = [
  "window",
  "document",
  "location",
  "addEventListener",
  "fetch",
  "caches",
  "navigator",
  "indexedDB",
  "getComputedStyle",
  "setTimeout",
  "clearTimeout",
] as const;

interface FakeEl {
  id: string;
  tag: string;
  className: string;
  textContent: string;
  type: string;
  src: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  offsetWidth: number;
  offsetHeight: number;
  offsetLeft: number;
  offsetTop: number;
  rectWidth: number;
  sameOriginFlag: boolean;
  removed: boolean;
  layoutReads: number;
  blurred: number;
  focused: number;
  replacedUrls: string[];
  posted: { msg: any; origin: string; transfer?: Transferable[] }[];
  listeners: Map<string, ((e?: any) => void)[]>;
  children: FakeEl[];
  contentWindow: any;
  cloneNode: () => FakeEl;
  removeAttribute: (name: string) => void;
  setAttribute: (name: string, val: string) => void;
  addEventListener: (type: string, fn: (e?: any) => void) => void;
  getBoundingClientRect: () => { width: number };
  replaceWith: (next: FakeEl) => void;
  before: (next: FakeEl) => void;
  remove: () => void;
  append: (...els: FakeEl[]) => void;
  blur: () => void;
  focus: () => void;
}

function makeFakeDom(opts: { metas: Record<string, string>; search?: string; hash?: string; onFrameFocus?: (el: FakeEl) => void }) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const winListeners = new Map<string, ((e?: any) => void)[]>();
  const domNodes: FakeEl[] = [];
  let activeElement: any = null;

  const makeEl = (tag: string, id = "", sameOriginFlag = false): FakeEl => {
    const el: FakeEl = {
      id,
      tag,
      className: "",
      textContent: "",
      type: "",
      src: "",
      attrs: {},
      style: { cssText: "", opacity: "" },
      offsetWidth: 400,
      offsetHeight: 300,
      offsetLeft: 10,
      offsetTop: 20,
      rectWidth: 200,
      sameOriginFlag,
      removed: false,
      layoutReads: 0,
      blurred: 0,
      focused: 0,
      replacedUrls: [],
      posted: [],
      listeners: new Map(),
      children: [],
      contentWindow: null,
      cloneNode() {
        const c = makeEl(el.tag, el.id, false);
        c.src = el.src;
        return c;
      },
      removeAttribute(name: string) {
        if (name == "id") el.id = "";
        if (name == "src") el.src = "";
        delete el.attrs[name];
      },
      setAttribute(name: string, val: string) {
        el.attrs[name] = val;
      },
      addEventListener(type: string, fn: (e?: any) => void) {
        const list = el.listeners.get(type) ?? [];
        list.push(fn);
        el.listeners.set(type, list);
      },
      getBoundingClientRect() {
        return { width: el.rectWidth };
      },
      replaceWith(next: FakeEl) {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 1, next);
        else domNodes.push(next);
        el.removed = true;
      },
      before(next: FakeEl) {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 0, next);
        else domNodes.unshift(next);
      },
      remove() {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 1);
        el.removed = true;
      },
      append(...els: FakeEl[]) {
        el.children.push(...els);
      },
      blur() {
        el.blurred++;
      },
      focus() {
        el.focused++;
        activeElement = el;
        opts.onFrameFocus?.(el);
      },
    };
    let ow = el.offsetWidth;
    Object.defineProperty(el, "offsetWidth", {
      get() {
        el.layoutReads++;
        return ow;
      },
      set(v: number) {
        ow = v;
      },
      configurable: true,
    });
    el.contentWindow = {
      get location() {
        if (!el.sameOriginFlag) throw new DOMException("cross-origin");
        return {
          href: el.src || "about:blank",
          replace(u: string) {
            el.replacedUrls.push(u);
          },
        };
      },
      postMessage(msg: any, origin: string, transfer?: Transferable[]) {
        el.posted.push({ msg, origin, transfer });
      },
    };
    return el;
  };

  const initialFrame = makeEl("iframe", "frame", false);
  domNodes.push(initialFrame);
  const body = makeEl("body");
  body.append = (...els: FakeEl[]) => {
    for (const c of els) {
      body.children.push(c);
      domNodes.push(c);
    }
  };
  const win: Record<string, any> = {};
  const set = (k: (typeof ENV_KEYS)[number], value: unknown) =>
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });

  set("window", win);
  set("location", new URL(`${APP}/ada/notes${opts.search ?? ""}${opts.hash ?? ""}`));
  set("document", {
    get activeElement() {
      return activeElement;
    },
    set activeElement(v: any) {
      activeElement = v;
    },
    body,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => domNodes.find((n) => n.id == id) ?? null,
    querySelector: (sel: string) => {
      const m = /meta\[name="([^"]+)"\]/.exec(sel);
      if (m) return m[1]! in opts.metas ? { content: opts.metas[m[1]!] } : null;
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        return domNodes.find((n) => n.className == cls) ?? null;
      }
      return null;
    },
  });
  set("addEventListener", (type: string, fn: (e?: any) => void) => {
    const list = winListeners.get(type) ?? [];
    list.push(fn);
    winListeners.set(type, list);
  });
  set("getComputedStyle", () => ({
    transform: "none",
    transformOrigin: "0px 0px",
    clipPath: "none",
    zIndex: "2",
    visibility: "visible",
  }));
  set("caches", {
    keys: async () => [],
    match: async () => undefined,
    open: async () => ({ match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => false }),
    delete: async () => false,
  });
  set("indexedDB", { databases: async () => [] });
  set("navigator", { serviceWorker: { controller: {} } });

  const emitWin = (type: string, ev: any = {}) => {
    for (const fn of winListeners.get(type) ?? []) fn(ev);
  };
  const emitEl = (el: FakeEl, type: string, ev: any = {}) => {
    for (const fn of el.listeners.get(type) ?? []) fn(ev);
  };

  return {
    win,
    domNodes,
    initialFrame,
    curFrame: () => domNodes.find((n) => n.id == "frame") ?? null,
    setActive: (v: any) => {
      activeElement = v;
    },
    set,
    emitWin,
    emitEl,
    restore() {
      for (const k of ENV_KEYS) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

function openPortFor(dom: ReturnType<typeof makeFakeDom>, el: FakeEl): MessagePort {
  const before = el.posted.length;
  dom.emitWin("message", { origin: PAGES, source: el.contentWindow, data: { type: "erga-pf-ready" } });
  const msg = el.posted.slice(before).find((p) => p.msg?.type == "erga-pf-port");
  if (!msg?.transfer?.[0]) throw new Error("expected erga-pf-port");
  const port = msg.transfer[0] as MessagePort;
  port.start();
  return port;
}

defineOracle<{ scenario: ViewerFramesScenario }, { scenario: ViewerFramesScenario }, null>({
  id: "client.viewer-frames-protocol",
  owns: ["client/inline/viewer-frames.ts"],
  law: {
    id: "client.viewer-frames-protocol.law",
    statement:
      "viewerFrames enforces parent-fetch method/path/origin security, header sanitization & CSP mapping, Range/HEAD/204/304 & multi-chunk/slice handling, prefetch matching/abort, >256KiB streaming with backpressure/cancel/error, idle-first 4-port eviction & pagehide teardown, frame-swap mount/show/abort/retry/deep-replace, and focus-crossing loop guards.",
    authority: "client/inline/viewer-frames.ts",
  },
  histories: {
    fixed: [
      { name: "parent-fetch-methods-paths-headers-streaming-and-eviction", history: { scenario: "parentFetchStreamingAndPorts" } },
      { name: "frame-swap-retry-focus-and-url-helpers", history: { scenario: "frameSwapRetryFocusAndHelpers" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        if (plan.scenario == "parentFetchStreamingAndPorts") {
          // 1. Missing docId refuses parent-fetch with 400.
          const noDocDom = makeFakeDom({ metas: { "erga-pages": `${PAGES}/ada/notes` } });
          let noDoc400 = false;
          try {
            noDocDom.set("fetch", async () => new Response("ok"));
            viewerFrames(PAGES);
            const p = openPortFor(noDocDom, noDocDom.initialFrame);
            const r = await new Promise<any>((res, rej) => {
              const t = setTimeout(() => rej(new Error("noDoc400 timed out")), 200);
              p.onmessage = (ev) => {
                if (ev.data?.type != "erga-pf-ack") {
                  clearTimeout(t);
                  res(ev.data);
                }
              };
              p.postMessage({ type: "erga-pf-fetch", id: 1, method: "GET", path: "/ada/notes/index.html" });
            });
            noDoc400 = r.status == 400 && r.statusText == "Bad request";
            p.close();
          } finally {
            noDocDom.restore();
          }

          // 2. Main parent-fetch, headers, streaming, cancellation, error paths, and port eviction suite.
          // Note: erga-pages intentionally omits trailing slash to test normalization, and ?user=alice tests userQuery!
          const dom = makeFakeDom({
            metas: { "erga-doc": "doc1", "erga-pages": `${PAGES}/ada/notes`, "erga-page": "index.html" },
            search: "?user=alice",
          });
          const openPorts: MessagePort[] = [];
          try {
            const fetches: { url: string; init?: RequestInit }[] = [];
            const streamGates: { push: (c: Uint8Array) => void; close: () => void; error: (e: Error) => void; aborted: () => boolean }[] =
              [];
            dom.set("fetch", async (url: string, init?: RequestInit) => {
              fetches.push({ url, init });
              if (url.includes("/files/redirect.html"))
                return new Response("", { status: 200, headers: { "x-erga-redirect": "/ada/notes/target.html" } });
              if (url.includes("/files/gzip.txt"))
                return new Response("hi", {
                  status: 200,
                  headers: {
                    "content-type": "text/plain",
                    "content-encoding": "gzip",
                    "content-length": "99",
                    "x-erga-frame-csp": `frame-ancestors ${APP}`,
                    "x-secret": "nope",
                  },
                });
              if (url.includes("/files/plain.txt"))
                return new Response("hello", {
                  status: 200,
                  headers: { "content-type": "text/plain", "content-length": "5", etag: '"e1"' },
                });
              if (url.includes("/files/empty204")) return new Response(null, { status: 204 });
              if (url.includes("/files/notmod304")) return new Response(null, { status: 304 });
              if (url.includes("/files/sliced.bin")) {
                const backing = new Uint8Array([0, 1, 2, 10, 20, 30, 40, 50, 99]).buffer;
                const view = new Uint8Array(backing, 3, 5);
                return new Response(
                  new ReadableStream({
                    start(ctrl) {
                      ctrl.enqueue(view);
                      ctrl.close();
                    },
                  }),
                  { status: 200 }
                );
              }
              if (url.includes("/files/multi.bin")) {
                return new Response(
                  new ReadableStream({
                    start(ctrl) {
                      ctrl.enqueue(new Uint8Array([1, 2]));
                      ctrl.enqueue(new Uint8Array([3, 4, 5]));
                      ctrl.close();
                    },
                  }),
                  { status: 200 }
                );
              }
              if (url.includes("/files/throw.html")) throw new Error("network down");
              if (url.includes("/files/err500.html")) return new Response("boom", { status: 500 });
              if (url.includes("/files/stream-")) {
                let ctrlRef!: ReadableStreamDefaultController<Uint8Array>;
                const body = new ReadableStream<Uint8Array>({
                  start(c) {
                    ctrlRef = c;
                  },
                });
                streamGates.push({
                  push: (chunk) => ctrlRef.enqueue(chunk),
                  close: () => ctrlRef.close(),
                  error: (e) => ctrlRef.error(e),
                  aborted: () => Boolean(init?.signal?.aborted),
                });
                return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
              }
              return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
            });

            viewerFrames(PAGES);
            const api = dom.win.ergaFrames;

            // Reject erga-pf-ready from wrong origin or unknown source!
            const beforeBad = dom.initialFrame.posted.length;
            dom.emitWin("message", {
              origin: "https://evil.example",
              source: dom.initialFrame.contentWindow,
              data: { type: "erga-pf-ready" },
            });
            dom.emitWin("message", { origin: PAGES, source: {}, data: { type: "erga-pf-ready" } });
            const badOriginRejected = dom.initialFrame.posted.length == beforeBad;

            // Watcher exception must not break notePf; check pfWatch receives items.
            const watched: { url: string; page: boolean }[] = [];
            api.pfWatch(() => {
              throw new Error("watcher boom");
            });
            api.pfWatch((item: { url: string; page: boolean }) => watched.push(item));

            // Prefetch skipped on ?erga-v=, outside prefix, or badRel; started on normal page, then aborted on mismatched request!
            api.boot(`${PAGES}/ada/notes/index.html?erga-v=2`);
            api.boot(`${PAGES}/other/index.html`);
            api.boot(`${PAGES}/ada/notes/../escape.html`);
            const noBogusPrefetch = fetches.length == 0;
            api.boot(`${PAGES}/ada/notes/index.html`);
            const prefetchSignal = fetches.at(-1)?.init?.signal;
            const prefetchStartedOk = fetches.length == 1 && fetches[0]?.url == `${APP}/d/doc1/files/index.html?user=alice`;

            const port = openPortFor(dom, dom.initialFrame);
            openPorts.push(port);
            let nextId = 1;
            const ask = (msg: Record<string, unknown>) =>
              new Promise<any>((resolve, reject) => {
                const id = nextId++;
                const timer = setTimeout(() => {
                  port.removeEventListener("message", onMsg);
                  reject(new Error(`pf ask timed out: ${String(msg.path)}`));
                }, 250);
                const onMsg = (ev: MessageEvent) => {
                  if (ev.data?.id != id || ev.data?.type == "erga-pf-ack") return;
                  clearTimeout(timer);
                  port.removeEventListener("message", onMsg);
                  resolve(ev.data);
                };
                port.addEventListener("message", onMsg);
                port.postMessage({ type: "erga-pf-fetch", id, ...msg });
              });

            // Requesting a DIFFERENT page aborts the unused prefetch!
            await ask({ method: "GET", path: "/ada/notes/other.html", navigate: true });
            const prefetchAborted = prefetchSignal?.aborted === true;

            // Method/path/security checks.
            const r405 = await ask({ method: "POST", path: "/ada/notes/index.html" });
            const r400 = await ask({ method: "GET", path: 123 });
            const rBadErga1 = await ask({ method: "GET", path: "/_erga/../x" });
            const rOkErga1 = await ask({ method: "GET", path: "/_erga/app.js" });
            const cacheErga1 = fetches.at(-1)?.init?.cache;
            const rBadErga2 = await ask({ method: "GET", path: "/erga/../x" });
            const rOkErga2 = await ask({ method: "GET", path: "/erga/erga.css" });
            const cacheErga2 = fetches.at(-1)?.init?.cache;
            const rBarePrefix = await ask({ method: "GET", path: "/ada/notes" });
            const rOutside404 = await ask({ method: "GET", path: "/other/a.txt" });
            const rBadDocRel = await ask({ method: "GET", path: "/ada/notes/../a.txt" });
            const rRedir = await ask({ method: "GET", path: "/ada/notes/redirect.html" });
            const rGzip = await ask({ method: "GET", path: "/ada/notes/gzip.txt" });
            const rPlain = await ask({ method: "GET", path: "/ada/notes/plain.txt" });
            const pfAfterPlain1 = api.pfFetched.length;
            await ask({ method: "GET", path: "/ada/notes/plain.txt" }); // duplicate -> must NOT grow pfFetched!
            const pfAfterPlainDup = api.pfFetched.length;
            await ask({ method: "GET", path: "/ada/notes/plain.txt", navigate: true }); // page:true -> distinct key!
            const pfAfterPlainPage = api.pfFetched.length;
            const rHead = await ask({ method: "HEAD", path: "/ada/notes/head-only.txt" });
            const pfAfterHead = api.pfFetched.length;
            const rReloadHdr = await ask({ method: "GET", path: "/ada/notes/index.html", navigate: true, search: "?erga-v=3" });
            const reloadHdrVal = (fetches.at(-1)?.init?.headers as Record<string, string>)?.["x-erga-reload"];
            const r204 = await ask({ method: "GET", path: "/ada/notes/empty204" });
            const r304 = await ask({ method: "GET", path: "/ada/notes/notmod304" });
            const pfBeforeRange = api.pfFetched.length;
            const rRange = await ask({ method: "GET", path: "/ada/notes/range.bin", range: "bytes=0-3" });
            const pfAfterRange = api.pfFetched.length;
            const rangeFetch = fetches.at(-1);
            const rSliced = await ask({ method: "GET", path: "/ada/notes/sliced.bin" });
            const rMulti = await ask({ method: "GET", path: "/ada/notes/multi.bin" });
            const rThrow502 = await ask({ method: "GET", path: "/ada/notes/throw.html", pageHeader: true });
            const rErr500 = await ask({ method: "GET", path: "/ada/notes/err500.html", navigate: true });
            const gzipHdrs = new Map<string, string>(rGzip.headers);
            const plainHdrs = new Map<string, string>(rPlain.headers);
            const slicedBytes = new Uint8Array(rSliced.body);
            const multiBytes = new Uint8Array(rMulti.body);

            const basicChecks: Record<string, boolean> = {
              noDoc400,
              badOriginRejected,
              noBogusPrefetch,
              prefetchStartedOk,
              prefetchAborted,
              watched: watched.length > 0,
              r405:
                r405.status == 405 &&
                r405.statusText == "Method not allowed" &&
                r405.headers?.[0]?.[0] == "content-type" &&
                r405.headers?.[0]?.[1] == "text/plain; charset=utf-8",
              r400: r400.status == 400 && r400.statusText == "Bad request",
              rBadErga1: rBadErga1.status == 403 && rBadErga1.statusText == "Forbidden",
              rOkErga1: rOkErga1.status == 200 && cacheErga1 == "force-cache",
              rBadErga2: rBadErga2.status == 403 && rBadErga2.statusText == "Forbidden",
              rOkErga2: rOkErga2.status == 200 && cacheErga2 == "default",
              rBarePrefix: rBarePrefix.redirect == "/ada/notes/",
              rOutside404: rOutside404.status == 404 && rOutside404.statusText == "Not found",
              rBadDocRel: rBadDocRel.status == 403 && rBadDocRel.statusText == "Forbidden",
              rRedir: rRedir.redirect == "/ada/notes/target.html",
              gzip:
                !gzipHdrs.has("content-length") &&
                !gzipHdrs.has("x-secret") &&
                gzipHdrs.get("content-security-policy") == `frame-ancestors ${APP}`,
              plain:
                plainHdrs.get("content-length") == "5" &&
                plainHdrs.get("etag") == '"e1"' &&
                pfAfterPlainDup == pfAfterPlain1 &&
                pfAfterPlainPage == pfAfterPlain1 + 1 &&
                pfAfterHead == pfAfterPlainPage &&
                rReloadHdr.status == 200 &&
                reloadHdrVal == "1",
              noBodies: rHead.body === null && r204.status == 204 && r204.body === null && r304.status == 304 && r304.body === null,
              range:
                rRange.status == 200 &&
                (rangeFetch?.init?.headers as Record<string, string>)?.Range == "bytes=0-3" &&
                (rangeFetch?.init?.headers as Record<string, string>)?.[PF_HEADER] == "1" &&
                rangeFetch?.init?.cache == "no-store" &&
                pfAfterRange == pfBeforeRange,
              sliced: slicedBytes.join(",") == "10,20,30,40,50",
              multi: multiBytes.join(",") == "1,2,3,4,5",
              errs: rThrow502.status == 502 && rThrow502.statusText == "Parent fetch failed" && rErr500.status == 500,
            };
            const failedBasic = Object.entries(basicChecks)
              .filter(([, v]) => !v)
              .map(([k]) => k);
            const basicPfOk = failedBasic.length == 0;

            // Streaming > 256 KiB with backpressure (STREAM_CREDITS = 4), erga-pf-pull, erga-pf-end, erga-pf-cancel, erga-pf-err!
            const streamEvs: any[] = [];
            const streamId = nextId++;
            port.addEventListener("message", (ev: MessageEvent) => {
              if (ev.data?.id == streamId) streamEvs.push(ev.data);
            });
            port.postMessage({ type: "erga-pf-fetch", id: streamId, method: "GET", path: "/ada/notes/stream-1" });
            for (let i = 0; i < 200 && streamGates.length < 1; i++) await new Promise<void>((r) => setImmediate(r));
            const g1 = streamGates[0]!;
            // Push 270 KiB (triggers streaming + chunk 1), then chunks 2, 3, 4 (uses all 4 credits), then chunk 5 (blocked on credits!).
            g1.push(new Uint8Array(270 * 1024).fill(1));
            g1.push(new Uint8Array(8).fill(2));
            g1.push(new Uint8Array(8).fill(3));
            g1.push(new Uint8Array(8).fill(4));
            g1.push(new Uint8Array(8).fill(5));
            for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
            const chunksBeforePull = streamEvs.filter((e) => e.type == "erga-pf-chunk").length;
            port.postMessage({ type: "erga-pf-pull", id: streamId });
            g1.close();
            for (let i = 0; i < 200 && !streamEvs.some((e) => e.type == "erga-pf-end"); i++)
              await new Promise<void>((r) => setImmediate(r));
            const streamBackpressureOk =
              streamEvs.some((e) => e.type == "erga-pf-head" && e.status == 200) &&
              chunksBeforePull == 4 &&
              streamEvs.filter((e) => e.type == "erga-pf-chunk").length == 5 &&
              streamEvs.some((e) => e.type == "erga-pf-end");

            // Stream cancel aborts signal & sends no erga-pf-end; stream reader error after head sends erga-pf-err!
            const cancelEvs: any[] = [];
            const cancelId = nextId++;
            port.addEventListener("message", (ev: MessageEvent) => {
              if (ev.data?.id == cancelId) cancelEvs.push(ev.data);
            });
            port.postMessage({ type: "erga-pf-fetch", id: cancelId, method: "GET", path: "/ada/notes/stream-cancel" });
            for (let i = 0; i < 200 && streamGates.length < 2; i++) await new Promise<void>((r) => setImmediate(r));
            const g2 = streamGates[1]!;
            g2.push(new Uint8Array(270 * 1024));
            for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
            port.postMessage({ type: "erga-pf-cancel", id: cancelId });
            for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));

            const errEvs: any[] = [];
            const errId = nextId++;
            port.addEventListener("message", (ev: MessageEvent) => {
              if (ev.data?.id == errId) errEvs.push(ev.data);
            });
            port.postMessage({ type: "erga-pf-fetch", id: errId, method: "GET", path: "/ada/notes/stream-err" });
            for (let i = 0; i < 200 && streamGates.length < 3; i++) await new Promise<void>((r) => setImmediate(r));
            const g3 = streamGates[2]!;
            g3.push(new Uint8Array(270 * 1024));
            for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
            g3.error(new Error("read fail"));
            for (let i = 0; i < 200 && !errEvs.some((e) => e.type == "erga-pf-err"); i++) await new Promise<void>((r) => setImmediate(r));
            const cancelAndErrOk =
              g2.aborted() === true && !cancelEvs.some((e) => e.type == "erga-pf-end") && errEvs.some((e) => e.type == "erga-pf-err");

            // Port eviction: make port 1 busy with an active stream, open idle ports 2, 3, 4; opening port 5 MUST evict idle port 2 (not busy port 1)!
            const p1Byes: any[] = [];
            port.addEventListener("message", (ev: MessageEvent) => {
              if (ev.data?.type == "erga-pf-bye") p1Byes.push(ev.data);
            });
            port.postMessage({ type: "erga-pf-fetch", id: nextId++, method: "GET", path: "/ada/notes/stream-busy1" });
            for (let i = 0; i < 200 && streamGates.length < 4; i++) await new Promise<void>((r) => setImmediate(r));
            const p2 = openPortFor(dom, dom.initialFrame);
            const p3 = openPortFor(dom, dom.initialFrame);
            const p4 = openPortFor(dom, dom.initialFrame);
            openPorts.push(p2, p3, p4);
            let p2Bye: boolean = false;
            p2.onmessage = (ev) => {
              if (ev.data?.type == "erga-pf-bye") p2Bye = true;
            };
            const p5 = openPortFor(dom, dom.initialFrame);
            openPorts.push(p5);
            for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
            const idleEvictedFirst = Boolean(p2Bye) && p1Byes.length == 0;

            // Now make p3, p4, p5 busy too (all 4 live ports busy!) -> opening p6 evicts oldest busy port (port 1) and aborts its stream!
            p3.postMessage({ type: "erga-pf-fetch", id: 1, method: "GET", path: "/ada/notes/stream-b3" });
            p4.postMessage({ type: "erga-pf-fetch", id: 1, method: "GET", path: "/ada/notes/stream-b4" });
            p5.postMessage({ type: "erga-pf-fetch", id: 1, method: "GET", path: "/ada/notes/stream-b5" });
            for (let i = 0; i < 200 && streamGates.length < 7; i++) await new Promise<void>((r) => setImmediate(r));
            const p6 = openPortFor(dom, dom.initialFrame);
            openPorts.push(p6);
            for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
            const oldestBusyEvicted = p1Byes.length == 1 && streamGates[3]!.aborted() === true;

            // Incoming erga-pf-bye on p3 closes it cleanly without echoing bye; pagehide sends bye to remaining live ports & aborts prefetch!
            let p3GotBye = false;
            p3.onmessage = (ev) => {
              if (ev.data?.type == "erga-pf-bye") p3GotBye = true;
            };
            p3.postMessage({ type: "erga-pf-bye" });
            let p6GotBye: boolean = false;
            p6.onmessage = (ev) => {
              if (ev.data?.type == "erga-pf-bye") p6GotBye = true;
            };
            for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
            dom.emitWin("pagehide");
            for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
            const byeAndPagehideOk = !p3GotBye && Boolean(p6GotBye);

            // notePf 200-item cap!
            const pCap = openPortFor(dom, dom.initialFrame);
            openPorts.push(pCap);
            for (let i = 0; i < 205; i++) {
              await new Promise<void>((res, rej) => {
                const id = 1000 + i;
                const t = setTimeout(() => {
                  pCap.removeEventListener("message", onM);
                  rej(new Error(`cap fetch timed out at ${i}`));
                }, 250);
                const onM = (ev: MessageEvent) => {
                  if (ev.data?.id == id && ev.data?.type != "erga-pf-ack") {
                    clearTimeout(t);
                    pCap.removeEventListener("message", onM);
                    res();
                  }
                };
                pCap.addEventListener("message", onM);
                pCap.postMessage({ type: "erga-pf-fetch", id, method: "GET", path: `/ada/notes/cap-${i}.txt` });
              });
            }
            const cap200Ok = api.pfFetched.length == 200;

            ok(
              basicPfOk && streamBackpressureOk && cancelAndErrOk && idleEvictedFirst && oldestBusyEvicted && byeAndPagehideOk && cap200Ok,
              `pf failed: basic=${basicPfOk}(${failedBasic.join(",")}) str=${streamBackpressureOk} ce=${cancelAndErrOk} idle=${idleEvictedFirst} busy=${oldestBusyEvicted} bye=${byeAndPagehideOk} cap=${cap200Ok}(${api.pfFetched.length})`
            );
          } finally {
            for (const p of openPorts) p.close();
            dom.restore();
          }
        } else {
          // frameSwapRetryFocusAndHelpers
          const timers = new Map<number, { fn: () => void; ms: number }>();
          let nextTid = 1;
          let nestedFocusFired = false;
          let domRef!: ReturnType<typeof makeFakeDom>;
          const dom = makeFakeDom({
            metas: { "erga-doc": "doc1", "erga-pages": `${PAGES}/ada/notes/`, "erga-page": "sub/my page.html" },
            search: "?foo=1&edit&bar=2",
            hash: "#sec",
            onFrameFocus: () => {
              // Simulate browser firing window focus re-entrantly during f.focus() to test `fixing` guard!
              if (!nestedFocusFired) {
                nestedFocusFired = true;
                domRef.emitWin("focus", { target: domRef.win });
              }
            },
          });
          domRef = dom;
          try {
            dom.set("fetch", async () => new Response("ok"));
            dom.set("setTimeout", (fn: () => void, ms = 0) => {
              const id = nextTid++;
              timers.set(id, { fn, ms });
              return id;
            });
            dom.set("clearTimeout", (id: number) => {
              timers.delete(id);
            });
            const fireNextTimer = () => {
              const first = timers.entries().next().value as [number, { fn: () => void; ms: number }] | undefined;
              if (!first) return null;
              timers.delete(first[0]);
              first[1].fn();
              return first[1].ms;
            };

            viewerFrames(PAGES);
            const api = dom.win.ergaFrames;

            // 1. URL helpers, src(), scale(), from(), send() before spoke!
            const editOn = dom.win.ergaEditAddress() === true;
            const withEditOff = dom.win.ergaWithEdit("/ada/notes", false) == "/ada/notes?foo=1&bar=2";
            const withEditOn = dom.win.ergaWithEdit("/ada/notes", true) == "/ada/notes?foo=1&bar=2&edit";
            // When ?edit is the ONLY query param, turning edit off must omit trailing "?"!
            dom.set("location", new URL(`${APP}/ada/notes?edit#sec`));
            const withEditBareOff = dom.win.ergaWithEdit("/ada/notes", false) == "/ada/notes";
            dom.set("location", new URL(`${APP}/ada/notes?foo=1&edit&bar=2#sec`));
            const srcOk = api.src() == `${PAGES}/ada/notes/sub/my%20page.html`;
            const scaleHalf = api.scale() == 0.5;
            dom.initialFrame.offsetWidth = 0;
            const scaleZero = api.scale() == 1;
            dom.initialFrame.offsetWidth = 400;
            const fromGood = api.from({ origin: PAGES, source: dom.initialFrame.contentWindow }) === true;
            const fromBadOrigin = api.from({ origin: "https://evil.example", source: dom.initialFrame.contentWindow }) === false;
            const fromNull = api.from({ origin: PAGES, source: null }) === false;
            const sendBeforeSpoke = api.send({ type: "ping" }) === false;
            const helpersOk =
              editOn &&
              withEditOff &&
              withEditOn &&
              withEditBareOff &&
              srcOk &&
              scaleHalf &&
              scaleZero &&
              fromGood &&
              fromBadOrigin &&
              fromNull &&
              sendBeforeSpoke;

            // 2. Boot, same-origin load no-op, cross-origin silent loads -> retry backoff -> fail alert -> "Try again" recovery!
            api.boot(`${PAGES}/ada/notes/index.html`);
            dom.initialFrame.sameOriginFlag = true;
            dom.emitEl(dom.initialFrame, "load"); // same-origin -> no silent retry!
            const noRetryOnSameOrigin = timers.size == 0;
            dom.initialFrame.sameOriginFlag = false;
            let tries = 0;
            while (!dom.domNodes.some((n) => n.className == "erga-frame-failed") && tries < 10) {
              const cur = dom.curFrame()!;
              dom.emitEl(cur, "load");
              fireNextTimer();
              tries++;
            }
            const failNote = dom.domNodes.find((n) => n.className == "erga-frame-failed");
            const failP = failNote?.children.find((c) => c.tag == "p");
            const tryAgainBtn = failNote?.children.find((c) => c.tag == "button");
            const failAlertOk =
              noRetryOnSameOrigin &&
              failNote?.tag == "div" &&
              failNote?.attrs.role == "alert" &&
              failP?.textContent.includes("couldn\u2019t load") === true &&
              tryAgainBtn?.textContent == "Try again" &&
              dom.curFrame()!.style.opacity == "0";
            // Clicking "Try again" clears alert and replaces #frame with a fresh clone (layout read before src set!).
            const preAgainFrame = dom.curFrame()!;
            dom.emitEl(tryAgainBtn!, "click");
            const postAgainFrame = dom.curFrame()!;
            const againOk =
              !dom.domNodes.some((n) => n.className == "erga-frame-failed") &&
              postAgainFrame != preAgainFrame &&
              postAgainFrame.layoutReads >= 1;

            // 3. erga-hello (sets spoke, sends erga-focus if focused, enables send() with & without transfer, blocks send() if sameOrigin).
            dom.setActive(postAgainFrame);
            dom.emitWin("message", { origin: PAGES, source: postAgainFrame.contentWindow, data: { type: "erga-hello", deep: false } });
            const gotFocusMsg = postAgainFrame.posted.some((p) => p.msg?.type == "erga-focus");
            const sendAfterHello = api.send({ type: "hi" }) === true;
            const ch = new MessageChannel();
            const sendWithTransfer = api.send({ type: "port" }, [ch.port2]) === true;
            ch.port1.close();
            postAgainFrame.sameOriginFlag = true;
            const sendBlockedSameOrigin = api.send({ type: "no" }) === false;
            postAgainFrame.sameOriginFlag = false;
            // After spoke, watchLoad does NOT fire silent!
            timers.clear();
            dom.emitEl(postAgainFrame, "load");
            const noSilentAfterSpoke = timers.size == 0;
            const helloAndSendOk = gotFocusMsg && sendAfterHello && sendWithTransfer && sendBlockedSameOrigin && noSilentAfterSpoke;

            // 4. Reload swap (mount -> old fixed style -> fromOld pf-ready -> new erga-hello sends erga-leave & focuses -> wrong keep ignored -> matching erga-placed shows!).
            postAgainFrame.style.cssText = "border: 1px solid red";
            api.reload("?v=1");
            const newFrame1 = dom.curFrame()!;
            const mountedOk =
              newFrame1 != postAgainFrame &&
              postAgainFrame.id == "" &&
              postAgainFrame.style.position == "fixed" &&
              postAgainFrame.style.left == "10px" &&
              postAgainFrame.style.top == "20px" &&
              postAgainFrame.style.display == "block" &&
              postAgainFrame.style.border == "0" &&
              postAgainFrame.style.transition == "none" &&
              newFrame1.style.cssText == "opacity: 0" &&
              newFrame1.src.includes("?v=1&erga-keep=");
            const keepKey = /erga-keep=([^&#]+)/.exec(newFrame1.src)?.[1] ?? "";
            // erga-pf-ready from OLD frame during swap is accepted!
            const oldPort = openPortFor(dom, postAgainFrame);
            oldPort.close();
            // Stale load event on OLD frame (el != frame()) is ignored!
            timers.clear();
            dom.emitEl(postAgainFrame, "load");
            const staleLoadIgnored = timers.size == 0;
            dom.setActive(postAgainFrame);
            const focusBeforeHello = newFrame1.focused;
            const pressBeforeHello = postAgainFrame.style.pointerEvents;
            dom.emitWin("message", { origin: PAGES, source: newFrame1.contentWindow, data: { type: "erga-hello", deep: false } });
            const oldGotLeave = postAgainFrame.posted.some((p) => p.msg?.type == "erga-leave");
            // (A press goes through the old page to the new one, which has the keys: steady.e2e.ts has the lost keys.)
            const oldTakesNoPress = pressBeforeHello != "none" && postAgainFrame.style.pointerEvents == "none";
            const newFocusedFromOld = newFrame1.focused == focusBeforeHello + 1;
            // Mismatched keep is ignored; matching keep removes old and shows newFrame1!
            dom.emitWin("message", { origin: PAGES, source: newFrame1.contentWindow, data: { type: "erga-placed", keep: "wrong" } });
            const stillHasOld = !postAgainFrame.removed;
            dom.emitWin("message", { origin: PAGES, source: newFrame1.contentWindow, data: { type: "erga-placed", keep: keepKey } });
            const swapShowOk =
              mountedOk &&
              staleLoadIgnored &&
              oldGotLeave &&
              oldTakesNoPress &&
              newFocusedFromOld &&
              stillHasOld &&
              postAgainFrame.removed &&
              newFrame1.style.opacity == "";

            // 5. Second reload: reload-while-loading triggers replace(old) clone, then silent loads exhaust retries -> abort restores old frame id & cssText and sends erga-reload-stop!
            timers.clear();
            newFrame1.style.cssText = "margin: 4px";
            api.reload("");
            const loadingFrameA = dom.curFrame()!;
            api.reload("?v=2"); // reload while loading -> replace with old present!
            const loadingFrameB = dom.curFrame()!;
            const replacedWhileLoading = loadingFrameB != loadingFrameA && loadingFrameB != newFrame1;
            let abortTries = 0;
            while (dom.curFrame() != newFrame1 && abortTries < 8) {
              dom.emitEl(dom.curFrame()!, "load");
              fireNextTimer();
              abortTries++;
            }
            const abortOk =
              replacedWhileLoading &&
              dom.curFrame() == newFrame1 &&
              newFrame1.id == "frame" &&
              newFrame1.style.cssText == "margin: 4px" &&
              newFrame1.posted.some((p) => p.msg?.type == "erga-reload-stop");

            // 5b. Reload reaching placing (`erga-hello`), then WAIT_MS timeout -> show removes old and reveals new frame!
            timers.clear();
            api.reload("");
            const placedTimeoutFrame = dom.curFrame()!;
            dom.emitWin("message", { origin: PAGES, source: placedTimeoutFrame.contentWindow, data: { type: "erga-hello", deep: false } });
            const waitMs = fireNextTimer();
            const timeoutShowOk =
              waitMs == 4000 && dom.curFrame() == placedTimeoutFrame && newFrame1.removed && placedTimeoutFrame.style.opacity == "";

            // 6. Deep reload (`deep: true`) uses location.replace and clears spoke; erga-pf-error, erga-missing & erga-unavailable each settle booting cleanly.
            dom.emitWin("message", { origin: PAGES, source: placedTimeoutFrame.contentWindow, data: { type: "erga-hello", deep: true } });
            placedTimeoutFrame.sameOriginFlag = true; // allow fake contentWindow.location.replace
            api.reload("?d=1");
            const deepReplaced =
              placedTimeoutFrame.replacedUrls.length == 1 &&
              placedTimeoutFrame.replacedUrls[0]!.includes("?d=1&erga-keep=") &&
              api.send({ type: "after-deep" }) === false;
            placedTimeoutFrame.sameOriginFlag = false;
            // Boot -> erga-pf-error settles (subsequent load does NOT schedule backoff!); same for erga-missing & erga-unavailable!
            timers.clear();
            dom.emitWin("message", { origin: PAGES, source: placedTimeoutFrame.contentWindow, data: { type: "erga-pf-error" } });
            dom.emitEl(placedTimeoutFrame, "load");
            const pfErrSettled = timers.size == 0;
            api.boot(`${PAGES}/ada/notes/index.html`);
            dom.emitWin("message", { origin: PAGES, source: placedTimeoutFrame.contentWindow, data: { type: "erga-missing" } });
            dom.emitEl(placedTimeoutFrame, "load");
            const missingSettled = timers.size == 0;
            api.boot(`${PAGES}/ada/notes/index.html`);
            dom.emitWin("message", { origin: PAGES, source: placedTimeoutFrame.contentWindow, data: { type: "erga-unavailable" } });
            dom.emitEl(placedTimeoutFrame, "load");
            const unavailSettled = timers.size == 0;

            // 7. Focus crossing handoff: window focus while activeElement==frame queues blur()+focus() with fixing guard;
            //    window blur before queued task cancels handoff via focusSeq!
            timers.clear();
            const fCur = dom.curFrame()!;
            const b0 = fCur.blurred;
            const f0 = fCur.focused;
            dom.setActive(fCur);
            // Ignored when target != window
            dom.emitWin("focus", { target: {} });
            const ignoredBadTarget = timers.size == 0;
            // Real focus crossing -> queues 1 task -> firing runs blur+focus once (re-entrant focus inside focus() ignored by `fixing`!).
            nestedFocusFired = false;
            dom.emitWin("focus", { target: dom.win });
            fireNextTimer();
            const handoffRan = fCur.blurred == b0 + 1 && fCur.focused == f0 + 1 && timers.size == 0;
            // Focus crossing cancelled when blur increments focusSeq before task runs!
            dom.emitWin("focus", { target: dom.win });
            dom.emitWin("blur");
            fireNextTimer();
            const cancelledByBlur = fCur.blurred == b0 + 1 && fCur.focused == f0 + 1;
            const focusOk = ignoredBadTarget && handoffRan && cancelledByBlur;

            ok(
              helpersOk &&
                failAlertOk &&
                againOk &&
                helloAndSendOk &&
                swapShowOk &&
                abortOk &&
                timeoutShowOk &&
                deepReplaced &&
                pfErrSettled &&
                missingSettled &&
                unavailSettled &&
                focusOk,
              `swap/focus failed: h=${helpersOk} fail=${failAlertOk} ag=${againOk} hs=${helloAndSendOk} sw=${swapShowOk} ab=${abortOk} ts=${timeoutShowOk} dp=${deepReplaced} pe=${pfErrSettled} ms=${missingSettled} us=${unavailSettled} foc=${focusOk}`
            );
          } finally {
            dom.restore();
          }
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("client.viewer-frames-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("client.viewer-frames-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-bad-origin-pf-port-granted",
      law: "client.viewer-frames-protocol.law",
      history: "parent-fetch-methods-paths-headers-streaming-and-eviction",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "bad origin port granted" } } : o)),
    },
  ],
  determinism: true,
});
