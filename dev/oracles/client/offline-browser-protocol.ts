// Protocol oracle for shared/browser/offline.ts:
//   - keepWrite sign-out race MUST return false after undo so offline-sw.ts does not call prune() -> caches.open(OFFLINE_CACHE)
//     and recreate the cache right after sign-out deleted it.
//   - keepOffline retries transient registration errors while online (backoff [250, 750, 2000, 5000, 10000]: a connection the network broke can take seconds to come back), falls back to getRegistration("/"),
//     filters loaded() resources, deduplicates erga-keep messages, and resets dedup on controllerchange to a new active worker.
//   - keepParentFetchPage reuses OFFLINE_CACHE or fetches online with PF/PAGE headers, preserves authentic head & strips content-length,
//     and fails closed on offline miss / non-ok / missing head / sign-out race.
//   - signInOffline, rememberOrigin dedup, clearOffline (clearLocal, deleteKept, cache deletes, matching SW unregister), and idb() error handling.
// Imported by dev/oracles/client/parent-fetch-offline-laws.ts.

import offlineWorker from "../../../client/inline/offline-sw.ts";
import {
  clearOffline,
  deleteKept,
  keepOffline,
  keepParentFetchPage,
  keepWrite,
  rememberOrigin,
  signInOffline,
} from "../../../shared/browser/offline.ts";
import {
  DOC_FILES_CACHE,
  KEPT_AT,
  KEPT_DB,
  keptAddress,
  LOADER_CACHE,
  OFFLINE_CACHE,
  ORIGINS_KEY,
  PAGE_HEADER,
  PF_HEADER,
  SIGNED_OUT,
} from "../../../shared/offline.ts";
import { APP_WORKER_PATH } from "../../../shared/assets.ts";
import { defineOracle, pass, violation } from "../index.ts";

const APP = "https://erga.example";
const SHELL_URL = `${APP}/ada/notes`;
const VALID_BASE_HTML =
  '<!doctype html><html><head><script data-erga>window.__erga={"prefix":"/ada/notes/","src":"old:0"};</script></head><body><p>old</p></body></html>';

type OfflineScenario = "signoutRaceKeepWriteAndSwPrune" | "keepOfflineRetryDedupAndHandoff" | "keepParentFetchRememberClearAndIdb";

const ENV_KEYS = [
  "self",
  "window",
  "document",
  "location",
  "addEventListener",
  "fetch",
  "caches",
  "navigator",
  "indexedDB",
  "IDBOpenDBRequest",
  "localStorage",
  "performance",
  "setTimeout",
] as const;

function makeOfflineEnv() {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const cacheStore = new Map<string, Map<string, Response>>();
  const cacheOpens: string[] = [];
  let onCachePut: ((name: string, url: string) => void) | null = null;
  const openBucket = (name: string) => {
    cacheOpens.push(name);
    let b = cacheStore.get(name);
    if (!b) cacheStore.set(name, (b = new Map()));
    return {
      match: async (k: string | Request) => b!.get(typeof k == "string" ? k : k.url)?.clone(),
      put: async (k: string | Request, res: Response) => {
        const u = typeof k == "string" ? k : k.url;
        b!.set(u, res);
        onCachePut?.(name, u);
      },
      keys: async () => [...b!.keys()].map((u) => new Request(u)),
      delete: async (k: string | Request) => b!.delete(typeof k == "string" ? k : k.url),
    };
  };
  const cachesObj = {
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
  };

  class FakeOpenReq {
    result = { close() {} };
    onsuccess?: () => void;
    onerror?: () => void;
    onblocked?: () => void;
  }
  const dbs = new Set<string>();
  const deletedDbs: string[] = [];
  let idbMode: "ok" | "error" | "blocked" | "throw" = "ok";
  let closedOpenCount = 0;
  const indexedDBObj = {
    databases: async () => [...dbs].map((name) => ({ name })),
    open: (name: string) => {
      if (idbMode == "throw") throw new Error("idb throw");
      const req = new FakeOpenReq();
      req.result = {
        close() {
          closedOpenCount++;
        },
      };
      if (idbMode == "ok") {
        dbs.add(name);
        queueMicrotask(() => req.onsuccess?.());
      } else if (idbMode == "error") {
        queueMicrotask(() => req.onerror?.());
      } else {
        queueMicrotask(() => req.onblocked?.());
      }
      return req;
    },
    deleteDatabase: (name: string) => {
      if (idbMode == "throw") throw new Error("idb del throw");
      const req: { onsuccess?: () => void; onerror?: () => void } = {};
      deletedDbs.push(name);
      if (idbMode == "ok") {
        dbs.delete(name);
        queueMicrotask(() => req.onsuccess?.());
      } else {
        queueMicrotask(() => req.onerror?.());
      }
      return req;
    },
  };

  const lsMap = new Map<string, string>();
  let lsThrows = false;
  let lsSetCalls = 0;
  const localStorageObj = {
    get length() {
      if (lsThrows) throw new Error("ls denied");
      return lsMap.size;
    },
    key: (i: number) => [...lsMap.keys()][i] ?? null,
    getItem: (k: string) => {
      if (lsThrows) throw new Error("ls denied");
      return lsMap.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (lsThrows) throw new Error("ls denied");
      lsSetCalls++;
      lsMap.set(k, v);
    },
    removeItem: (k: string) => {
      if (lsThrows) throw new Error("ls denied");
      lsMap.delete(k);
    },
  };

  const set = (k: (typeof ENV_KEYS)[number], value: unknown) =>
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });

  set("caches", cachesObj);
  set("IDBOpenDBRequest", FakeOpenReq);
  set("indexedDB", indexedDBObj);
  set("localStorage", localStorageObj);
  set("location", new URL(SHELL_URL));
  set("performance", { getEntriesByType: () => [] });
  set("window", {});
  set("document", { readyState: "complete" });
  set("addEventListener", () => {});

  return {
    cacheStore,
    cacheOpens,
    dbs,
    deletedDbs,
    lsMap,
    set,
    setOnCachePut: (fn: ((name: string, url: string) => void) | null) => {
      onCachePut = fn;
    },
    setIdbMode: (m: "ok" | "error" | "blocked" | "throw") => {
      idbMode = m;
    },
    setLsThrows: (v: boolean) => {
      lsThrows = v;
    },
    getLsSetCalls: () => lsSetCalls,
    getClosedOpenCount: () => closedOpenCount,
    restore() {
      for (const k of ENV_KEYS) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

async function flushMicrotasks(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

defineOracle<{ scenario: OfflineScenario }, { scenario: OfflineScenario }, null>({
  id: "client.offline-browser-protocol",
  owns: ["shared/browser/offline.ts"],
  law: {
    id: "client.offline-browser-protocol.law",
    statement:
      "keepWrite returns false when sign-out races a write (preventing offline-sw prune from reopening OFFLINE_CACHE after sign-out), keepOffline retries registration and deduplicates erga-keep across controller handoffs, keepParentFetchPage updates only authentic copies under keepWrite, and clearOffline wipes all caches, replicas, localStorage keys, and matching workers.",
    authority: "shared/browser/offline.ts, client/inline/offline-sw.ts",
  },
  histories: {
    fixed: [
      {
        name: "signout-race-keepwrite-returns-false-and-sw-does-not-reopen-cache",
        history: { scenario: "signoutRaceKeepWriteAndSwPrune" },
      },
      { name: "keep-offline-retry-dedup-and-controller-handoff", history: { scenario: "keepOfflineRetryDedupAndHandoff" } },
      { name: "keep-parent-fetch-remember-clear-and-idb", history: { scenario: "keepParentFetchRememberClearAndIdb" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const env = makeOfflineEnv();
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });
        try {
          if (plan.scenario == "signoutRaceKeepWriteAndSwPrune") {
            env.set("navigator", { onLine: true, serviceWorker: undefined });

            // 1. Direct keepWrite: when already signed out, write() does not run and returns false.
            env.dbs.add(SIGNED_OUT);
            let ranSignedOut = false;
            const wroteSignedOut = await keepWrite(
              async () => {
                ranSignedOut = true;
              },
              async () => {}
            );

            // 2. Direct keepWrite: sign-out races DURING write() -> undo runs AND keepWrite MUST return false!
            env.dbs.delete(SIGNED_OUT);
            let undone: boolean = false;
            const wroteRaced = await keepWrite(
              async () => {
                env.dbs.add(SIGNED_OUT);
              },
              async () => {
                undone = true;
              }
            );

            // 3. Direct keepWrite: normal signed-in write -> undo does NOT run and returns true.
            env.dbs.delete(SIGNED_OUT);
            let normalUndo = false;
            const wroteNormal = await keepWrite(
              async () => {},
              async () => {
                normalUndo = true;
              }
            );

            // 4. End-to-end with a FRESH offlineWorker() (pruned == 0): sign-out racing cache.put MUST NOT let prune()
            //    call caches.open(OFFLINE_CACHE) and recreate the cache after undo deleted it!
            const swListeners = new Map<string, ((e: any) => void)[]>();
            const waits: Promise<unknown>[] = [];
            env.set("self", {
              addEventListener(type: string, fn: (e: any) => void) {
                const list = swListeners.get(type) ?? [];
                list.push(fn);
                swListeners.set(type, list);
              },
              skipWaiting: async () => {},
              clients: { claim: async () => {} },
            });
            env.set("fetch", async () => new Response("body{color:red}", { status: 200, headers: { "content-type": "text/css" } }));
            offlineWorker();
            env.cacheOpens.length = 0;
            env.setOnCachePut((name) => {
              if (name == OFFLINE_CACHE) env.dbs.add(SIGNED_OUT);
            });
            let responded: Promise<Response> | null = null;
            for (const fn of swListeners.get("fetch") ?? []) {
              fn({
                request: new Request(`${APP}/erga/erga.css`),
                respondWith(p: Promise<Response>) {
                  responded = p;
                },
                waitUntil(p: Promise<unknown>) {
                  waits.push(p);
                },
              });
            }
            if (responded) await responded;
            await Promise.all(waits.splice(0));
            env.setOnCachePut(null);
            const swCacheRecreated = env.cacheStore.has(OFFLINE_CACHE);
            const swOpenCount = env.cacheOpens.filter((n) => n == OFFLINE_CACHE).length;

            // 5. keepParentFetchPage when sign-out races its cache.put MUST undo AND return false!
            env.dbs.delete(SIGNED_OUT);
            env.cacheStore.clear();
            env.set(
              "fetch",
              async () =>
                new Response(VALID_BASE_HTML, {
                  status: 200,
                  headers: { "content-type": "text/html", "content-length": String(VALID_BASE_HTML.length) },
                })
            );
            env.setOnCachePut((name) => {
              if (name == OFFLINE_CACHE) env.dbs.add(SIGNED_OUT);
            });
            const kpfRaced = await keepParentFetchPage("doc1", "index.html", "<p>new</p>");
            env.setOnCachePut(null);
            const kpfCacheCleared = !env.cacheStore.has(OFFLINE_CACHE);

            ok(
              !ranSignedOut &&
                wroteSignedOut === false &&
                Boolean(undone) &&
                wroteRaced === false &&
                !normalUndo &&
                wroteNormal === true &&
                !swCacheRecreated &&
                swOpenCount == 1 &&
                kpfRaced === false &&
                kpfCacheCleared,
              `keepWrite race failed: so=${ranSignedOut}/${wroteSignedOut} raced=${undone}/${wroteRaced} norm=${normalUndo}/${wroteNormal} swRecreated=${swCacheRecreated}(opens=${swOpenCount}) kpf=${kpfRaced}/${kpfCacheCleared}`
            );
          } else if (plan.scenario == "keepOfflineRetryDedupAndHandoff") {
            const delays: number[] = [];
            env.set("setTimeout", (fn: () => void, ms?: number) => {
              delays.push(ms ?? 0);
              fn();
              return 1;
            });

            // 1. Missing navigator.serviceWorker -> returns false.
            env.set("navigator", { onLine: true, serviceWorker: undefined });
            const noSw = await keepOffline(SHELL_URL);

            // 2. Offline transient register failure stops immediately (0 backoff delays) & falls back to getRegistration("/").
            let regAttempts = 0;
            let fallbackUsed = false;
            const winListeners = new Map<string, ((e: any) => void)[]>();
            env.set("addEventListener", (t: string, fn: (e: any) => void) => {
              const list = winListeners.get(t) ?? [];
              list.push(fn);
              winListeners.set(t, list);
            });
            env.set("navigator", {
              onLine: false,
              serviceWorker: {
                controller: null,
                register: async () => {
                  regAttempts++;
                  throw new Error("offline");
                },
                getRegistration: async (scope: string) => {
                  fallbackUsed = scope == "/";
                  return undefined;
                },
                ready: Promise.resolve({ active: null }),
              },
            });
            const offlineFail = await keepOffline(SHELL_URL);
            const offlineOk = noSw === false && offlineFail === false && regAttempts == 1 && delays.length == 0 && fallbackUsed;

            // 3. Online retries with backoff [250, 750, 2000, 5000, 10000] (6 attempts total), falls back to getRegistration("/"), clears SIGNED_OUT,
            //    filters loaded() resources, deduplicates across load & same-worker pfWatch, and resets dedup when controllerchange switches worker!
            // Also verify readyState == "complete" does NOT attach a load listener and empty urls/pf omits those keys.
            const completeLoads: any[] = [];
            const completePosted: any[] = [];
            env.set("addEventListener", (t: string, fn: (e: any) => void) => {
              if (t == "load") completeLoads.push(fn);
            });
            env.set("document", { readyState: "complete" });
            env.set("window", {});
            env.set("performance", { getEntriesByType: () => [] });
            env.set("navigator", {
              onLine: true,
              serviceWorker: {
                controller: null,
                register: async () => ({ active: { postMessage: (m: any) => completePosted.push(m) } }),
                ready: Promise.resolve({ active: { postMessage: (m: any) => completePosted.push(m) } }),
              },
            });
            await keepOffline(SHELL_URL);
            await flushMicrotasks();
            const completeOk =
              completeLoads.length == 0 &&
              completePosted.length == 1 &&
              completePosted[0].page == SHELL_URL &&
              !("urls" in completePosted[0]) &&
              !("pf" in completePosted[0]);

            const loadOpts: any[] = [];
            winListeners.clear();
            env.set("addEventListener", (t: string, fn: (e: any) => void, o?: any) => {
              if (t == "load") loadOpts.push(o);
              const list = winListeners.get(t) ?? [];
              list.push(fn);
              winListeners.set(t, list);
            });
            env.dbs.add(SIGNED_OUT);
            delays.length = 0;
            regAttempts = 0;
            const posted1: any[] = [];
            const posted2: any[] = [];
            const w1 = { postMessage: (m: any) => posted1.push(m) };
            const w2 = { postMessage: (m: any) => posted2.push(m) };
            let activeWorker: { postMessage: (m: any) => void } | null = null;
            let controller: { postMessage: (m: any) => void } | null = null;
            const ctrlCbs: (() => void)[] = [];
            const pfWatchCbs: ((item: { url: string; page: boolean }, uncontrolled?: boolean) => void)[] = [];
            const pfFetched: { url: string; page: boolean }[] = [{ url: `${APP}/d/d1/files/index.html`, page: true }];
            const resources = [
              { initiatorType: "script", name: `${APP}/_erga/app.js` },
              { initiatorType: "link", name: `${APP}/_erga/app.css` },
              { initiatorType: "fetch", name: `${APP}/api/skip` },
              { initiatorType: "xmlhttprequest", name: `${APP}/api/skip2` },
              { initiatorType: "iframe", name: `${APP}/frame/skip` },
              { initiatorType: "img", name: "data:image/png;base64,AA==" },
            ];
            env.set("performance", { getEntriesByType: (t: string) => (t == "resource" ? resources : []) });
            env.set("document", { readyState: "loading" });
            env.set("window", {
              ergaFrames: {
                pfFetched,
                pfWatch: (cb: (item: { url: string; page: boolean }, uncontrolled?: boolean) => void) => pfWatchCbs.push(cb),
              },
            });
            const regScopes: string[] = [];
            env.set("navigator", {
              onLine: true,
              serviceWorker: {
                get controller() {
                  return controller;
                },
                register: async (path: string, opts: { scope: string }) => {
                  regAttempts++;
                  regScopes.push(`${path}@${opts.scope}`);
                  throw new Error("transient");
                },
                getRegistration: async () => ({ active: w1 }),
                get ready() {
                  return Promise.resolve({ active: activeWorker });
                },
                addEventListener: (t: string, fn: () => void) => {
                  if (t == "controllerchange") ctrlCbs.push(fn);
                },
              },
            });
            const started = await keepOffline(SHELL_URL);
            await flushMicrotasks();
            // While activeWorker is null, nothing posted yet; when w1 activates and load fires, page + 2 urls + 1 pf sent!
            const noneWhileNull = posted1.length == 0;
            activeWorker = w1;
            for (const fn of winListeners.get("load") ?? []) fn({});
            await flushMicrotasks();
            const firstMsg = posted1[0];
            // Calling load/controllerchange again with SAME activeWorker and no new items sends NOTHING (dedup)!
            for (const fn of ctrlCbs) fn();
            await flushMicrotasks();
            const dedupSameWorker = posted1.length == 1;
            // Controlled browser + uncontrolled=false skips keep(); uncontrolled=true DOES send the new pf item only (without page/urls)!
            controller = w1;
            pfFetched.push({ url: `${APP}/d/d1/files/style.css`, page: false });
            for (const cb of pfWatchCbs) cb(pfFetched[1]!, false);
            await flushMicrotasks();
            const controlledSkipped = posted1.length == 1;
            for (const cb of pfWatchCbs) cb(pfFetched[1]!, true);
            await flushMicrotasks();
            const uncontrolledSent =
              posted1.length == 2 &&
              posted1[1].page === undefined &&
              posted1[1].urls === undefined &&
              posted1[1].pf?.length == 1 &&
              posted1[1].pf[0].url.endsWith("style.css");
            // Same URL as page=false vs page=true has distinct dedup key (`0|url` vs `1|url`), and new activeWorker (w2) resets all dedup!
            pfFetched.push({ url: `${APP}/d/d1/files/index.html`, page: false });
            for (const cb of pfWatchCbs) cb(pfFetched[2]!, true);
            await flushMicrotasks();
            const distinctPageFlagSent = posted1.length == 3 && posted1[2].pf?.length == 1 && posted1[2].pf[0].page === false;
            activeWorker = w2;
            for (const fn of ctrlCbs) fn();
            await flushMicrotasks();
            const handoffResetOk =
              posted2.length == 1 && posted2[0].page == SHELL_URL && posted2[0].urls?.length == 2 && posted2[0].pf?.length == 3;

            ok(
              offlineOk &&
                completeOk &&
                loadOpts[0]?.once === true &&
                started === true &&
                !env.dbs.has(SIGNED_OUT) &&
                regAttempts == 6 &&
                delays.join(",") == "250,750,2000,5000,10000" &&
                regScopes[0] == `${APP_WORKER_PATH}@/` &&
                noneWhileNull &&
                firstMsg?.type == "erga-keep" &&
                firstMsg?.page == SHELL_URL &&
                firstMsg?.urls?.join(",") == `${APP}/_erga/app.js,${APP}/_erga/app.css` &&
                firstMsg?.pf?.length == 1 &&
                dedupSameWorker &&
                controlledSkipped &&
                uncontrolledSent &&
                distinctPageFlagSent &&
                handoffResetOk,
              `keepOffline failed: off=${offlineOk} cmp=${completeOk} st=${started} att=${regAttempts} del=${delays.join(",")} nwn=${noneWhileNull} dedup=${dedupSameWorker} cs=${controlledSkipped} us=${uncontrolledSent} dp=${distinctPageFlagSent} ho=${handoffResetOk}`
            );
          } else {
            // keepParentFetchRememberClearAndIdb
            // 1. keepParentFetchPage: missing caches -> false; offline miss -> false; online fetch -> caches & deletes content-length & sets KEPT_AT;
            //    warm cache hit updates without network; bad status / bad HTML head -> false.
            env.set("caches", undefined);
            const noCaches = await keepParentFetchPage("d1", "index.html", "<p>x</p>");
            // Restore caches
            const env2 = makeOfflineEnv();
            try {
              const fetched: { url: string; init?: RequestInit }[] = [];
              let nextRes: () => Response = () =>
                new Response(VALID_BASE_HTML, {
                  status: 200,
                  headers: { "content-type": "text/html", "content-length": "999", "x-erga-frame-csp": "frame-ancestors 'self'" },
                });
              env2.set("fetch", async (url: string, init?: RequestInit) => {
                fetched.push({ url, init });
                return nextRes();
              });
              env2.set("navigator", { onLine: false, serviceWorker: { getRegistrations: async () => [] } });
              const offlineMiss = await keepParentFetchPage("d1", "sub/a b.html", "<p>v1</p>", "?user=ada");
              env2.set("navigator", { onLine: true, serviceWorker: { getRegistrations: async () => [] } });
              const onlineOk = await keepParentFetchPage("d1", "sub/a b.html", "<p>v1</p>", "?user=ada");
              const afterOnlineFetches = fetched.length;
              const wantUrl = `${APP}/d/d1/files/sub/a%20b.html?user=ada`;
              const cachedV1 = env2.cacheStore.get(OFFLINE_CACHE)?.get(keptAddress(wantUrl));
              const v1Text = cachedV1 ? await cachedV1.clone().text() : "";
              // Warm hit must NOT fetch network!
              const warmOk = await keepParentFetchPage("d1", "sub/a b.html", "<p>v2</p>", "?user=ada");
              const afterWarmFetches = fetched.length;
              const cachedV2 = env2.cacheStore.get(OFFLINE_CACHE)?.get(keptAddress(wantUrl));
              const v2Text = cachedV2 ? await cachedV2.clone().text() : "";
              // Non-ok fetch (even with valid HTML body!) & missing Erga head return false!
              nextRes = () => new Response(VALID_BASE_HTML, { status: 403 });
              const badStatus = await keepParentFetchPage("d1", "miss.html", "<p>x</p>");
              nextRes = () => new Response("<html><body>no erga head</body></html>", { status: 200 });
              const noHead = await keepParentFetchPage("d1", "nohead.html", "<p>x</p>");
              nextRes = () =>
                new Response("<!doctype html><html><head><script data-erga>/*no-src*/</script></head></html>", { status: 200 });
              const badPage = await keepParentFetchPage("d1", "badpage.html", "<p>x</p>");
              const kpfOk =
                noCaches === false &&
                offlineMiss === false &&
                afterOnlineFetches == 1 &&
                fetched[0]?.url == wantUrl &&
                fetched[0]?.init?.credentials == "same-origin" &&
                fetched[0]?.init?.cache == "no-store" &&
                (fetched[0]?.init?.headers as Record<string, string>)?.[PF_HEADER] == "1" &&
                (fetched[0]?.init?.headers as Record<string, string>)?.[PAGE_HEADER] == "1" &&
                onlineOk === true &&
                cachedV1?.headers.get("content-length") === null &&
                Number(cachedV1?.headers.get(KEPT_AT) ?? 0) > 0 &&
                v1Text.includes("<p>v1</p>") &&
                warmOk === true &&
                afterWarmFetches == afterOnlineFetches &&
                v2Text.includes("<p>v2</p>") &&
                badStatus === false &&
                noHead === false &&
                badPage === false;

              // 2. rememberOrigin deduplicates & swallows localStorage errors.
              // Put erga:hello:idx0 FIRST (index 0) so clearLocal's i >= 0 boundary is tested!
              env2.lsMap.set("erga:hello:idx0", "{}");
              rememberOrigin("https://a.pages.example");
              rememberOrigin("https://b.pages.example");
              const setsAfter2 = env2.getLsSetCalls();
              rememberOrigin("https://a.pages.example"); // duplicate -> must NOT call setItem again!
              const dedupOrigin = env2.getLsSetCalls() == setsAfter2;
              const savedOrigins = JSON.parse(env2.lsMap.get(ORIGINS_KEY) ?? "[]") as string[];
              env2.setLsThrows(true);
              rememberOrigin("https://c.pages.example"); // must not throw
              env2.setLsThrows(false);
              const rememberOk = dedupOrigin && savedOrigins.join(",") == "https://a.pages.example,https://b.pages.example";

              // 3. clearOffline marks SIGNED_OUT (closing opened DB handle), wipes erga:hello: & erga:title: (keeping other keys),
              //    deletes KEPT_DB + all 3 caches, and unregisters ONLY matching APP_WORKER_PATH registrations (active/waiting/installing).
              env2.lsMap.set("erga:hello:d1", "{}");
              env2.lsMap.set("erga:title:d1", "T");
              env2.lsMap.set("erga:other:d1", "keep");
              env2.cacheStore.set(DOC_FILES_CACHE, new Map([["k", new Response("x")]]));
              env2.cacheStore.set(LOADER_CACHE, new Map([["k", new Response("x")]]));
              const unreg: string[] = [];
              let slowUnregDone = false;
              env2.set("navigator", {
                onLine: true,
                serviceWorker: {
                  getRegistrations: async () => [
                    {
                      active: { scriptURL: `${APP}${APP_WORKER_PATH}` },
                      unregister: async () => {
                        await new Promise<void>((r) => setImmediate(r));
                        slowUnregDone = true;
                        unreg.push("active");
                      },
                    },
                    { waiting: { scriptURL: `${APP}${APP_WORKER_PATH}` }, unregister: async () => void unreg.push("waiting") },
                    { installing: { scriptURL: `${APP}${APP_WORKER_PATH}` }, unregister: async () => void unreg.push("installing") },
                    { active: { scriptURL: `${APP}/other-sw.js` }, unregister: async () => void unreg.push("other") },
                  ],
                },
              });
              await clearOffline();
              const clearOk =
                env2.dbs.has(SIGNED_OUT) &&
                env2.getClosedOpenCount() == 1 &&
                !env2.lsMap.has("erga:hello:idx0") &&
                !env2.lsMap.has("erga:hello:d1") &&
                !env2.lsMap.has("erga:title:d1") &&
                env2.lsMap.get("erga:other:d1") == "keep" &&
                env2.deletedDbs.includes(KEPT_DB) &&
                !env2.cacheStore.has(OFFLINE_CACHE) &&
                !env2.cacheStore.has(DOC_FILES_CACHE) &&
                !env2.cacheStore.has(LOADER_CACHE) &&
                Boolean(slowUnregDone) &&
                unreg.includes("active") &&
                unreg.includes("waiting") &&
                unreg.includes("installing") &&
                !unreg.includes("other");

              // 4. signInOffline unmarks SIGNED_OUT so subsequent keepWrite succeeds; idb() handles error, blocked (with timeout guard), and throw cleanly.
              await signInOffline();
              const afterSignIn =
                !env2.dbs.has(SIGNED_OUT) &&
                (await keepWrite(
                  async () => {},
                  async () => {}
                ));
              env2.setIdbMode("error");
              await deleteKept();
              env2.setIdbMode("blocked");
              let blockedDone = false;
              let bTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                clearOffline().then(() => {
                  blockedDone = true;
                }),
                new Promise<void>((r) => {
                  bTimer = setTimeout(r, 50);
                }),
              ]);
              if (bTimer !== undefined) clearTimeout(bTimer);
              env2.setIdbMode("throw");
              await deleteKept();
              env2.setIdbMode("ok");

              ok(
                kpfOk && rememberOk && clearOk && afterSignIn === true && Boolean(blockedDone),
                `kpf/clear failed: kpf=${kpfOk} rem=${rememberOk} clr=${clearOk} si=${afterSignIn} blk=${blockedDone}`
              );
            } finally {
              env2.restore();
            }
          }
        } finally {
          env.restore();
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("client.offline-browser-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("client.offline-browser-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-keepwrite-returning-true-after-signout-race",
      law: "client.offline-browser-protocol.law",
      history: "signout-race-keepwrite-returns-false-and-sw-does-not-reopen-cache",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "keepWrite returned true on signout race" } } : o)),
    },
  ],
  determinism: true,
});
