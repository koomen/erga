// Regression tests for parent-fetch offline caching (viewer-frames.ts + shared/browser/offline.ts + offline-sw.ts):
// proves that the document's first page (prefetched at boot before the app SW takes control) always lands in
// OFFLINE_CACHE by construction without duplicating network fetches on warm visits.

import { expect, test } from "bun:test";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { keepOffline } from "../../../shared/browser/offline.ts";
import { fakeCaches, fakeEvents, setGlobals, viewerPage } from "../../helpers/fake-browser.ts";
import { until } from "../../helpers/until.ts";
import { keptAddress, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";

/**
 * Wires real `viewerFrames`, real `keepOffline`, and real `offlineWorker` in one deterministic browser simulation:
 * window fetches route through `offlineWorker`'s `fetch` handler iff `navigator.serviceWorker.controller` is active,
 * and `active.postMessage` delivers `erga-keep` straight to `offlineWorker`'s `message` listener.
 */
function setupBrowser(opts: { initiallyControlled: boolean }) {
  const APP = "https://erga.example";
  const PAGES = "https://abcd1234-ada.erga-pages.example";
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
  const worker = fakeEvents();
  const swWaits: Promise<unknown>[] = [];

  // Inside SW handlers, `fetch` goes straight to the network; outside (window), `fetch` goes through `sw` iff controlled.
  let inSw = false;
  let controller: { postMessage: (d: unknown) => void } | null = null;
  const dispatchSwFetch = (req: Request): Promise<Response> | null => {
    let responded: Promise<Response> | null = null;
    inSw = true;
    try {
      swWaits.push(...worker.fire("fetch", { request: req, respondWith: (p: Promise<Response>) => void (responded = p) }));
    } finally {
      inSw = false;
    }
    return responded;
  };
  const activeWorker = { postMessage: (data: unknown) => void swWaits.push(...worker.fire("message", { data })) };
  if (opts.initiallyControlled) controller = activeWorker;

  const fetch = async (input: string | Request, init?: RequestInit) => {
    if (inSw || !controller) return networkFetch(input, init);
    const req = input instanceof Request ? input : new Request(input, init);
    return dispatchSwFetch(req) ?? networkFetch(req);
  };

  const container = fakeEvents();
  let resolveReady!: (reg: { active: typeof activeWorker }) => void;
  const ready = new Promise<{ active: typeof activeWorker }>((r) => {
    resolveReady = r;
  });
  const navigator = {
    onLine: true,
    serviceWorker: {
      get controller() {
        return controller;
      },
      register: async () => ({ active: controller }),
      getRegistration: async () => ({ active: controller }),
      ready,
      addEventListener: container.addEventListener,
    },
  };

  // The page with its frame, and the worker's own globals: one browser.
  const page = viewerPage(APP, PAGES);
  const { store, caches } = fakeCaches();
  const restore = setGlobals({
    ...page.globals,
    self: { addEventListener: worker.addEventListener, skipWaiting: async () => {}, clients: { claim: async () => {} } },
    fetch,
    caches,
    navigator,
    indexedDB: {
      databases: async () => [],
      deleteDatabase: () => {
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    },
    performance: { getEntriesByType: () => [] },
  });

  // Boot real offlineWorker() first (registers its fetch + message listeners).
  offlineWorker();
  if (opts.initiallyControlled) resolveReady({ active: activeWorker });

  viewerFrames(PAGES);
  const framesApi = page.frames() as { boot: (url: string) => void; pfFetched: { url: string; page: boolean }[] };

  const activateSw = () => {
    controller = activeWorker;
    resolveReady({ active: activeWorker });
    container.fire("controllerchange");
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

  const cacheKeys = () => [...(store.get(OFFLINE_CACHE)?.keys() ?? [])];

  return { APP, PAGES, framesApi, activateSw, openPort: page.openPort, flushSw, cacheKeys, networkFetches, restore };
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
    await until(async () => {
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
    await until(async () => {
      await b.flushSw();
      return b.cacheKeys().includes(`${b.APP}/d/abcd1234/files/style.css`);
    });
    expect(b.cacheKeys()).toContain(`${b.APP}/d/abcd1234/files/style.css`);
  } finally {
    b.restore();
  }
});
