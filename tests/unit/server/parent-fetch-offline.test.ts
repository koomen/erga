// Regression tests for parent-fetch offline caching (viewer-frames.ts + shared/browser/offline.ts + offline-sw.ts):
// proves that the document's first page (prefetched at boot before the app SW takes control) always lands in
// OFFLINE_CACHE by construction without duplicating network fetches on warm visits.

import { expect, test } from "bun:test";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { keepOffline } from "../../../shared/browser/offline.ts";
import { keptAddress, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";

async function waitFor(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 60 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
}

/**
 * Wires real `viewerFrames`, real `keepOffline`, and real `offlineWorker` in one deterministic browser simulation:
 * window fetches route through `offlineWorker`'s `fetch` handler iff `navigator.serviceWorker.controller` is active,
 * and `active.postMessage` delivers `erga-keep` straight to `offlineWorker`'s `message` listener.
 */
function setupBrowser(opts: { initiallyControlled: boolean }) {
  const APP = "https://erga.example";
  const PAGES = "https://abcd1234-ada.erga-pages.example";
  const keys = [
    "self",
    "window",
    "document",
    "location",
    "addEventListener",
    "fetch",
    "caches",
    "navigator",
    "indexedDB",
    "performance",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const cacheStore = new Map<string, Map<string, Response>>();
  const openBucket = (name: string) => {
    let b = cacheStore.get(name);
    if (!b) cacheStore.set(name, (b = new Map()));
    return {
      match: async (k: string | Request) => b!.get(typeof k == "string" ? k : k.url)?.clone(),
      put: async (k: string | Request, res: Response) => {
        b!.set(typeof k == "string" ? k : k.url, res);
      },
      keys: async () => [...b!.keys()].map((u) => new Request(u)),
      delete: async (k: string | Request) => b!.delete(typeof k == "string" ? k : k.url),
    };
  };
  Object.defineProperty(globalThis, "caches", {
    value: {
      keys: async () => [...cacheStore.keys()],
      match: async (k: string | Request, o?: { cacheName?: string }) => {
        const u = typeof k == "string" ? k : k.url;
        if (o?.cacheName) return cacheStore.get(o.cacheName)?.get(u)?.clone();
        for (const b of cacheStore.values()) {
          const hit = b.get(u);
          if (hit) return hit.clone();
        }
        return undefined;
      },
      open: async (name: string) => openBucket(name),
      delete: async (name: string) => cacheStore.delete(name),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "indexedDB", {
    value: {
      databases: async () => [],
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "performance", {
    value: { getEntriesByType: () => [] },
    configurable: true,
    writable: true,
  });

  // Network layer: records every actual HTTP request that leaves the browser.
  const networkFetches: { url: string; page: boolean; keep: boolean }[] = [];
  const networkFetch = async (input: string | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const u = new URL(req.url);
    networkFetches.push({
      url: u.pathname,
      page: req.headers.get(PAGE_HEADER) == "1",
      keep: req.headers.get("x-erga-keep") == "1",
    });
    if (u.pathname == "/ada/notes")
      return new Response("<!doctype html><title>Shell</title>", { status: 200, headers: { "content-type": "text/html" } });
    if (u.pathname == "/d/abcd1234/files/index.html") {
      if (req.headers.get(PF_HEADER) != "1" || req.headers.get(PAGE_HEADER) != "1") return new Response("forbidden", { status: 403 });
      return new Response("<script data-erga></script><h1>First page</h1>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "x-erga-frame-csp": `frame-ancestors ${APP}` },
      });
    }
    if (u.pathname == "/d/abcd1234/files/style.css")
      return new Response("h1{color:teal}", { status: 200, headers: { "content-type": "text/css" } });
    if (u.pathname == "/d/abcd1234/files/dot.svg")
      return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
    return new Response("not found", { status: 404 });
  };

  // Real offlineWorker() instance.
  const swListeners = new Map<string, ((e: any) => void)[]>();
  const swWaits: Promise<unknown>[] = [];
  const swSelf = {
    addEventListener(type: string, fn: (e: any) => void) {
      const list = swListeners.get(type) ?? [];
      list.push(fn);
      swListeners.set(type, list);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  Object.defineProperty(globalThis, "self", { value: swSelf, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });

  // Inside SW handlers, `fetch` goes straight to the network; outside (window), `fetch` goes through `sw` iff controlled.
  let inSw = false;
  let controller: { postMessage: (d: unknown) => void } | null = null;
  const dispatchSwFetch = (req: Request): Promise<Response> | null => {
    let responded: Promise<Response> | null = null;
    inSw = true;
    try {
      for (const fn of swListeners.get("fetch") ?? []) {
        fn({
          request: req,
          respondWith(p: Promise<Response>) {
            responded = p;
          },
          waitUntil(p: Promise<unknown>) {
            swWaits.push(p);
          },
        });
      }
    } finally {
      inSw = false;
    }
    return responded;
  };
  const activeWorker = {
    postMessage(data: unknown) {
      for (const fn of swListeners.get("message") ?? []) {
        fn({
          data,
          waitUntil(p: Promise<unknown>) {
            swWaits.push(p);
          },
        });
      }
    },
  };
  if (opts.initiallyControlled) controller = activeWorker;

  Object.defineProperty(globalThis, "fetch", {
    value: async (input: string | Request, init?: RequestInit) => {
      if (inSw || !controller) return networkFetch(input, init);
      const req = input instanceof Request ? input : new Request(input, init);
      const swRes = dispatchSwFetch(req);
      return swRes ?? networkFetch(req);
    },
    configurable: true,
    writable: true,
  });

  const ctrlListeners = new Set<() => void>();
  let resolveReady!: (reg: { active: typeof activeWorker }) => void;
  const ready = new Promise<{ active: typeof activeWorker }>((r) => {
    resolveReady = r;
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      onLine: true,
      serviceWorker: {
        get controller() {
          return controller;
        },
        register: async () => ({ active: controller }),
        getRegistration: async () => ({ active: controller }),
        ready,
        addEventListener: (type: string, fn: () => void) => {
          if (type == "controllerchange") ctrlListeners.add(fn);
        },
      },
    },
    configurable: true,
    writable: true,
  });

  // Boot real offlineWorker() first (registers its fetch + message listeners).
  offlineWorker();
  if (opts.initiallyControlled) resolveReady({ active: activeWorker });

  // Window + frame harness for real viewerFrames().
  const winListeners = new Map<string, ((e: any) => void)[]>();
  const postedToFrame: { msg: any; transfer?: Transferable[] }[] = [];
  const fakeFrame = {
    id: "frame",
    src: "",
    style: { cssText: "", opacity: "" },
    contentWindow: {
      get location(): never {
        throw new DOMException("cross-origin");
      },
      postMessage(msg: any, _origin: string, transfer?: Transferable[]) {
        postedToFrame.push({ msg, transfer });
      },
    },
    addEventListener() {},
  };
  const metas: Record<string, string> = {
    "erga-doc": "abcd1234",
    "erga-pages": `${PAGES}/ada/notes/`,
    "erga-page": "index.html",
  };
  const win: Record<string, unknown> = {};
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      readyState: "complete",
      activeElement: null,
      body: { append() {} },
      getElementById: (id: string) => (id == "frame" ? fakeFrame : null),
      querySelector: (sel: string) => {
        const m = /meta\[name="([^"]+)"\]/.exec(sel);
        return m ? { content: metas[m[1]] ?? "" } : null;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (type: string, fn: (e: any) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    configurable: true,
    writable: true,
  });

  viewerFrames(PAGES);
  const framesApi = win.ergaFrames as { boot: (url: string) => void; pfFetched: { url: string; page: boolean }[] };

  const activateSw = () => {
    controller = activeWorker;
    resolveReady({ active: activeWorker });
    for (const fn of ctrlListeners) fn();
  };

  const openPort = () => {
    for (const fn of winListeners.get("message") ?? []) {
      fn({ origin: PAGES, source: fakeFrame.contentWindow, data: { type: "erga-pf-ready" } });
    }
    const port = postedToFrame.find((p) => p.msg?.type == "erga-pf-port")!.transfer![0] as MessagePort;
    let nextId = 1;
    const ask = (path: string, extra: Record<string, unknown> = {}) =>
      new Promise<{ status: number; text: string }>((resolve) => {
        const id = nextId++;
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id != id || ev.data?.type == "erga-pf-ack") return;
          port.removeEventListener("message", onMsg);
          resolve({ status: ev.data.status, text: ev.data.body ? new TextDecoder().decode(ev.data.body) : "" });
        };
        port.addEventListener("message", onMsg);
        port.start();
        port.postMessage({ type: "erga-pf-fetch", id, method: "GET", path, ...extra });
      });
    return { ask, close: () => port.close() };
  };

  const flushSw = async () => {
    while (swWaits.length) {
      const batch = swWaits.splice(0);
      inSw = true;
      try {
        await Promise.all(batch);
      } finally {
        inSw = false;
      }
    }
  };

  const cacheKeys = () => [...(cacheStore.get(OFFLINE_CACHE)?.keys() ?? [])];

  const restore = () => {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };

  return { APP, PAGES, framesApi, activateSw, openPort, flushSw, cacheKeys, networkFetches, restore };
}

test("cold browser: first page prefetched before app SW claims client still lands in OFFLINE_CACHE by construction", async () => {
  const b = setupBrowser({ initiallyControlled: false });
  try {
    // 1. Page boot starts speculative prefetch of index.html while navigator.serviceWorker.controller is still null.
    b.framesApi.boot(`${b.PAGES}/ada/notes/index.html`);

    // 2. viewer.js runs keepOffline(); the app SW installs, activates, claims the page (controller != null),
    //    and fires sw.ready + controllerchange BEFORE the pages-origin SW asks for index.html over MessagePort.
    const keepDone = keepOffline(`${b.APP}/ada/notes`);
    b.activateSw();
    await keepDone;
    await b.flushSw();

    // 3. Pages-origin SW finishes installing and requests index.html (consuming the uncontrolled prefetch),
    //    followed by style.css and dot.svg (which DO go through the now-active app SW).
    const port = b.openPort();
    try {
      const page = await port.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
      expect(page.status).toBe(200);
      expect(page.text).toContain("First page");
      expect((await port.ask("/ada/notes/style.css")).status).toBe(200);
      expect((await port.ask("/ada/notes/dot.svg")).status).toBe(200);
    } finally {
      port.close();
    }
    await waitFor(async () => {
      await b.flushSw();
      return b.cacheKeys().includes(`${b.APP}/d/abcd1234/files/dot.svg`);
    });
    await b.flushSw();

    const keys = b.cacheKeys();
    expect(keys).toContain(keptAddress(`${b.APP}/ada/notes`));
    expect(keys).toContain(`${b.APP}/d/abcd1234/files/style.css`);
    expect(keys).toContain(`${b.APP}/d/abcd1234/files/dot.svg`);
    // Fails on fcf2a27a: prefetch bypassed the SW while controller was null, and pfWatch skipped keep() once controller activated.
    expect(keys).toContain(keptAddress(`${b.APP}/d/abcd1234/files/index.html`));
  } finally {
    b.restore();
  }
});

test("warm browser: first page prefetched with active app SW lands in OFFLINE_CACHE with 1 network fetch (no duplicate)", async () => {
  const b = setupBrowser({ initiallyControlled: true });
  try {
    b.framesApi.boot(`${b.PAGES}/ada/notes/index.html`);
    await keepOffline(`${b.APP}/ada/notes`);
    const port = b.openPort();
    try {
      expect((await port.ask("/ada/notes/index.html", { navigate: true, pageHeader: true })).status).toBe(200);
      expect((await port.ask("/ada/notes/style.css")).status).toBe(200);
    } finally {
      port.close();
    }
    await b.flushSw();

    expect(b.cacheKeys()).toContain(keptAddress(`${b.APP}/d/abcd1234/files/index.html`));
    const pageFetches = b.networkFetches.filter((f) => f.url == "/d/abcd1234/files/index.html");
    expect(pageFetches.length).toBe(1);
  } finally {
    b.restore();
  }
});

test("cold browser: uncontrolled boot occurring after keepOffline registered pfWatch still caches first page when SW activates", async () => {
  const b = setupBrowser({ initiallyControlled: false });
  try {
    const keepDone = keepOffline(`${b.APP}/ada/notes`);
    await Promise.resolve();
    // boot() runs while controller is still null (uncontrolled prefetch), after keepOffline registered its watcher.
    b.framesApi.boot(`${b.PAGES}/ada/notes/index.html`);
    b.activateSw();
    await keepDone;
    await b.flushSw();

    const port = b.openPort();
    try {
      expect((await port.ask("/ada/notes/index.html", { navigate: true, pageHeader: true })).status).toBe(200);
    } finally {
      port.close();
    }
    await b.flushSw();
    expect(b.cacheKeys()).toContain(keptAddress(`${b.APP}/d/abcd1234/files/index.html`));
  } finally {
    b.restore();
  }
});

test("cold browser: non-prefetched subresource started before SW claims client still lands in OFFLINE_CACHE", async () => {
  const b = setupBrowser({ initiallyControlled: false });
  try {
    const keepDone = keepOffline(`${b.APP}/ada/notes`);
    await Promise.resolve();
    const port = b.openPort();
    try {
      // style.css is requested via MessagePort while controller is still null; SW claims before response flushes.
      const cssP = port.ask("/ada/notes/style.css");
      b.activateSw();
      await keepDone;
      expect((await cssP).status).toBe(200);
    } finally {
      port.close();
    }
    await waitFor(async () => {
      await b.flushSw();
      return b.cacheKeys().includes(`${b.APP}/d/abcd1234/files/style.css`);
    });
    expect(b.cacheKeys()).toContain(`${b.APP}/d/abcd1234/files/style.css`);
  } finally {
    b.restore();
  }
});
