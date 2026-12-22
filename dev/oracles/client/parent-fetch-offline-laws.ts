// Erga Oracle for Parent-Fetch Offline Caching (client/common/frame-files.ts + shared/browser/offline.ts + offline-sw.ts):
// For any interleaving of browser boot/prefetch, keepOffline registration, app SW claim (controller activation),
// window.load, and pages-origin SW fetches (first page, subresources, extra page, live reload), every page and asset
// a person saw online (200 OK) must land in OFFLINE_CACHE by construction — and warm controlled browsers must not
// duplicate the initial page's network fetch.
//
// Fails on fcf2a27a (where cold boot prefetched index.html uncontrolled without notePf, then SW claimed before
// erga-pf-fetch arrived so pfWatch skipped keep() and serveParentFetch consumed the pre-controller prefetch).

import { Arbitrary, Schema } from "effect";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { keepOffline } from "../../../shared/browser/offline.ts";
import { keptAddress, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./offline-browser-protocol.ts";
import "./offline-clear-signout-protocol.ts";
import "./parent-fetch-loader-protocol.ts";
import "./parent-fetch-sw-protocol.ts";
import "./parent-fetch-sw-relay.ts";
import "./viewer-frames-protocol.ts";

const APP = "https://erga.example";
const PAGES = "https://abcd1234-ada.pages.example";
const DOC_PREFIX = "/ada/notes/";
const SHELL_URL = `${APP}/ada/notes`;

const SUBS = ["style.css", "dot.svg", "/_erga/reader-a1b2c3d4.js", "/erga/erga.css"] as const;
type SubAsset = (typeof SUBS)[number];

const PrioSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(15));

const OfflineInterleavingSchema = Schema.Struct({
  initiallyControlled: Schema.Boolean,
  docPage: Schema.Literals(["index.html", "docs/guide.html"]),
  extraPage: Schema.NullOr(Schema.Literal("other.html")),
  reloadFirst: Schema.Boolean,
  subMask: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(15)),
  pBoot: PrioSchema,
  pKeep: PrioSchema,
  pClaim: PrioSchema,
  pLoad: PrioSchema,
  pPfPage: PrioSchema,
  pPfSubs: PrioSchema,
  pPfExtra: PrioSchema,
  pPfReload: PrioSchema,
});
type OfflineInterleaving = typeof OfflineInterleavingSchema.Type;

type StepKind = "boot" | "keepOffline" | "claim" | "windowLoad" | "pfPage" | "pfSub" | "pfExtra" | "pfReload";

interface ResolvedPlan {
  readonly initiallyControlled: boolean;
  readonly docPage: "index.html" | "docs/guide.html";
  readonly extraPage: "other.html" | null;
  readonly reloadFirst: boolean;
  readonly subs: readonly SubAsset[];
  readonly steps: readonly { kind: StepKind; sub?: SubAsset }[];
}

function resolveInterleaving(h: OfflineInterleaving): ResolvedPlan {
  const subs = SUBS.filter((_, i) => ((h.subMask >> i) & 1) === 1);
  // Build a causally valid total order from the generated priorities:
  // - claim (when cold) always happens at or after keepOffline
  // - pfPage can happen only after boot (the iframe loads from boot())
  // - pfSub / pfExtra / pfReload happen after pfPage
  const pBoot = h.pBoot;
  const pKeep = h.pKeep;
  const pClaim = Math.max(pKeep, h.pClaim);
  const pPfPage = Math.max(pBoot, h.pPfPage);
  const pPfSubs = Math.max(pPfPage, h.pPfSubs);
  const pPfExtra = Math.max(pPfPage, h.pPfExtra);
  const pPfReload = Math.max(pPfPage, h.pPfReload);

  const items: { prio: number; tie: number; kind: StepKind; sub?: SubAsset }[] = [
    { prio: pBoot, tie: 0, kind: "boot" },
    { prio: pKeep, tie: 1, kind: "keepOffline" },
    ...(h.initiallyControlled ? [] : [{ prio: pClaim, tie: 2, kind: "claim" as const }]),
    { prio: h.pLoad, tie: 3, kind: "windowLoad" },
    { prio: pPfPage, tie: 4, kind: "pfPage" },
    ...subs.map((sub, i) => ({ prio: pPfSubs, tie: 5 + i, kind: "pfSub" as const, sub })),
    ...(h.extraPage ? [{ prio: pPfExtra, tie: 10, kind: "pfExtra" as const }] : []),
    ...(h.reloadFirst ? [{ prio: pPfReload, tie: 11, kind: "pfReload" as const }] : []),
  ];
  items.sort((a, b) => a.prio - b.prio || a.tie - b.tie);
  return {
    initiallyControlled: h.initiallyControlled,
    docPage: h.docPage,
    extraPage: h.extraPage,
    reloadFirst: h.reloadFirst,
    subs,
    steps: items.map(({ kind, sub }) => (sub ? { kind, sub } : { kind })),
  };
}

function targetUrlOf(relOrPath: string): string {
  if (relOrPath.startsWith("/_erga/") || relOrPath.startsWith("/erga/")) return `${APP}${relOrPath}`;
  return `${APP}/d/abcd1234/files/${relOrPath}`;
}

interface OfflineOutcome {
  readonly allOk: boolean;
  readonly missingKeys: readonly string[];
  readonly unexpectedKeys: readonly string[];
  readonly prefetchStarted: boolean;
  readonly warmDuplicateFirstPageFetch: boolean;
}

function modelExpected(plan: ResolvedPlan): OfflineOutcome {
  void plan;
  return {
    allOk: true,
    missingKeys: [],
    unexpectedKeys: [],
    prefetchStarted: true,
    warmDuplicateFirstPageFetch: false,
  };
}

function expectedCacheKeys(plan: ResolvedPlan): string[] {
  const keys = [keptAddress(SHELL_URL), keptAddress(targetUrlOf(plan.docPage))];
  if (plan.extraPage) keys.push(keptAddress(targetUrlOf(plan.extraPage)));
  for (const sub of plan.subs) keys.push(targetUrlOf(sub));
  return keys.sort();
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function driveReal(plan: ResolvedPlan, observe: (cp: string, v: unknown) => void): Promise<void> {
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

  const networkFetches: { path: string; page: boolean; keep: boolean }[] = [];
  const networkFetch = async (input: string | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const u = new URL(req.url);
    networkFetches.push({
      path: u.pathname,
      page: req.headers.get(PAGE_HEADER) == "1",
      keep: req.headers.get("x-erga-keep") == "1",
    });
    if (u.pathname == "/ada/notes")
      return new Response("<!doctype html><title>Shell</title>", { status: 200, headers: { "content-type": "text/html" } });
    if (u.pathname == `/d/abcd1234/files/${plan.docPage}` || u.pathname == "/d/abcd1234/files/other.html") {
      if (req.headers.get(PF_HEADER) != "1" || req.headers.get(PAGE_HEADER) != "1") return new Response("forbidden", { status: 403 });
      return new Response(`<script data-erga></script><h1>${u.pathname}</h1>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "x-erga-frame-csp": `frame-ancestors ${APP}` },
      });
    }
    if (u.pathname == "/d/abcd1234/files/style.css")
      return new Response("h1{color:teal}", { status: 200, headers: { "content-type": "text/css" } });
    if (u.pathname == "/d/abcd1234/files/dot.svg")
      return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } });
    if (u.pathname == "/_erga/reader-a1b2c3d4.js")
      return new Response("export default 1;", { status: 200, headers: { "content-type": "application/javascript" } });
    if (u.pathname == "/erga/erga.css") return new Response("body{margin:0}", { status: 200, headers: { "content-type": "text/css" } });
    return new Response("not found", { status: 404 });
  };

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
  Object.defineProperty(globalThis, "location", { value: new URL(SHELL_URL), configurable: true, writable: true });

  let controller: { postMessage: (d: unknown) => void } | null = null;
  const dispatchSwFetch = (req: Request): Promise<Response> | null => {
    let responded: Promise<Response> | null = null;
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
  if (plan.initiallyControlled) controller = activeWorker;

  Object.defineProperty(globalThis, "fetch", {
    value: async (input: string | Request, init?: RequestInit) => {
      // Service worker calls fetch(Request); window scripts (frame-files.ts) call fetch(string, init).
      if (input instanceof Request || !controller) return networkFetch(input, init);
      const req = new Request(input, init);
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

  offlineWorker();
  if (plan.initiallyControlled) resolveReady({ active: activeWorker });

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
    "erga-pages": `${PAGES}${DOC_PREFIX}`,
    "erga-page": plan.docPage,
  };
  const win: Record<string, unknown> = {};
  const docState = { readyState: "interactive" };
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      get readyState() {
        return docState.readyState;
      },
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
  const framesApi = win.ergaFrames as { boot: (url: string) => void };

  let port: MessagePort | null = null;
  let nextId = 1;
  const ensurePort = () => {
    if (port) return port;
    for (const fn of winListeners.get("message") ?? []) {
      fn({ origin: PAGES, source: fakeFrame.contentWindow, data: { type: "erga-pf-ready" } });
    }
    port = postedToFrame.find((p) => p.msg?.type == "erga-pf-port")!.transfer![0] as MessagePort;
    port.start();
    return port;
  };
  const ask = (path: string, extra: Record<string, unknown> = {}) =>
    new Promise<number>((resolve, reject) => {
      const p = ensurePort();
      const id = nextId++;
      const timer = setTimeout(() => {
        p.removeEventListener("message", onMsg);
        reject(new Error(`erga-pf-fetch(${path}) received no reply`));
      }, 250);
      const onMsg = (ev: MessageEvent) => {
        if (ev.data?.id != id || ev.data?.type == "erga-pf-ack") return;
        clearTimeout(timer);
        p.removeEventListener("message", onMsg);
        resolve(ev.data.status);
      };
      p.addEventListener("message", onMsg);
      p.postMessage({ type: "erga-pf-fetch", id, method: "GET", path, ...extra });
    });

  const flushSw = async () => {
    await flushMicrotasks();
    while (swWaits.length) {
      const batch = swWaits.splice(0);
      await Promise.all(batch);
      await flushMicrotasks();
    }
  };

  let keepPromise: Promise<boolean> | null = null;
  let allOk = true;
  let claimedBeforePfPage = false;
  let bootBeforeKeep = false;
  let bootSeen = false;
  let keepSeen = false;
  let prefetchStarted = false;

  try {
    if (plan.initiallyControlled) observe("reach", "warm-controlled");
    else observe("reach", "cold-uncontrolled");

    for (const step of plan.steps) {
      if (step.kind == "boot") {
        bootSeen = true;
        if (!keepSeen) bootBeforeKeep = true;
        framesApi.boot(`${PAGES}${DOC_PREFIX}${plan.docPage}`);
        await flushMicrotasks();
        if (networkFetches.some((f) => f.path == `/d/abcd1234/files/${plan.docPage}`)) prefetchStarted = true;
      } else if (step.kind == "keepOffline") {
        keepSeen = true;
        if (!bootSeen) observe("reach", "keep-before-boot");
        keepPromise = keepOffline(SHELL_URL);
        await flushMicrotasks();
      } else if (step.kind == "claim") {
        controller = activeWorker;
        resolveReady({ active: activeWorker });
        for (const fn of ctrlListeners) fn();
        await flushSw();
      } else if (step.kind == "windowLoad") {
        docState.readyState = "complete";
        for (const fn of winListeners.get("load") ?? []) fn({});
        await flushSw();
      } else if (step.kind == "pfPage") {
        if (!plan.initiallyControlled && controller) claimedBeforePfPage = true;
        if (!plan.initiallyControlled && !controller) observe("reach", "pf-page-before-claim");
        const status = await ask(`${DOC_PREFIX}${plan.docPage}`, { navigate: true, pageHeader: true });
        if (status != 200) allOk = false;
        await flushSw();
      } else if (step.kind == "pfSub" && step.sub) {
        if (!plan.initiallyControlled && !controller) observe("reach", "pf-sub-before-claim");
        const reqPath = step.sub.startsWith("/") ? step.sub : `${DOC_PREFIX}${step.sub}`;
        const status = await ask(reqPath);
        if (status != 200) allOk = false;
        await flushSw();
      } else if (step.kind == "pfExtra" && plan.extraPage) {
        observe("reach", "extra-page");
        const status = await ask(`${DOC_PREFIX}${plan.extraPage}`, { navigate: true, pageHeader: true });
        if (status != 200) allOk = false;
        await flushSw();
      } else if (step.kind == "pfReload") {
        observe("reach", "live-reload");
        const status = await ask(`${DOC_PREFIX}${plan.docPage}`, { navigate: true, pageHeader: true, search: "?erga-v=2" });
        if (status != 200) allOk = false;
        await flushSw();
      }
    }

    if (claimedBeforePfPage && bootBeforeKeep) observe("reach", "cold-claim-before-pf-page");
    if (keepPromise) await keepPromise;
    await flushSw();

    const cached = new Set(cacheStore.get(OFFLINE_CACHE)?.keys() ?? []);
    const required = expectedCacheKeys(plan);
    const requiredSet = new Set(required);
    const missingKeys = required.filter((k) => !cached.has(k));
    const unexpectedKeys = [...cached].filter((k) => !requiredSet.has(k)).sort();
    const firstPageFetches = networkFetches.filter((f) => f.path == `/d/abcd1234/files/${plan.docPage}`).length;
    const warmDuplicateFirstPageFetch = plan.initiallyControlled && !plan.reloadFirst && firstPageFetches > 1;

    observe("outcome", { allOk, missingKeys, unexpectedKeys, prefetchStarted, warmDuplicateFirstPageFetch });
  } finally {
    (port as MessagePort | null)?.close();
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
}

function driveToy(plan: ResolvedPlan, observe: (cp: string, v: unknown) => void): void {
  if (plan.initiallyControlled) observe("reach", "warm-controlled");
  else observe("reach", "cold-uncontrolled");
  let bootSeen = false;
  let keepSeen = false;
  let bootBeforeKeep = false;
  let controlled = plan.initiallyControlled;
  let claimedBeforePfPage = false;
  for (const step of plan.steps) {
    if (step.kind == "boot") {
      bootSeen = true;
      if (!keepSeen) bootBeforeKeep = true;
    } else if (step.kind == "keepOffline") {
      keepSeen = true;
      if (!bootSeen) observe("reach", "keep-before-boot");
    } else if (step.kind == "claim") {
      controlled = true;
    } else if (step.kind == "pfPage") {
      if (!plan.initiallyControlled && controlled) claimedBeforePfPage = true;
      if (!plan.initiallyControlled && !controlled) observe("reach", "pf-page-before-claim");
    } else if (step.kind == "pfSub") {
      if (!plan.initiallyControlled && !controlled) observe("reach", "pf-sub-before-claim");
    } else if (step.kind == "pfExtra") {
      observe("reach", "extra-page");
    } else if (step.kind == "pfReload") {
      observe("reach", "live-reload");
    }
  }
  if (claimedBeforePfPage && bootBeforeKeep) observe("reach", "cold-claim-before-pf-page");
  observe("outcome", modelExpected(plan));
}

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint == cp)?.value as OfflineOutcome | undefined;

defineOracle<OfflineInterleaving, ResolvedPlan, OfflineOutcome>({
  id: "client.parent-fetch-offline",
  owns: ["client/common/frame-files.ts", "client/inline/viewer-frames.ts", "shared/browser/offline.ts"],
  law: {
    id: "client.parent-fetch-offline.law",
    statement:
      "For any ordering of boot/prefetch, keepOffline registration, app SW controller claim, window.load, and pages-origin SW fetches, every online 200 page and subresource lands in OFFLINE_CACHE by construction, and warm controlled visits never duplicate the initial page network fetch.",
    authority: "client/common/frame-files.ts, client/inline/viewer-frames.ts, shared/browser/offline.ts, client/inline/offline-sw.ts",
  },
  arbitrary: Arbitrary.schema(OfflineInterleavingSchema),
  resolve: resolveInterleaving,
  histories: {
    fixedSeeds: [401, 402],
    runs: 40,
    random: true,
    fixed: [
      {
        name: "fcf2a27a-production-race-claim-before-pf-page",
        enters: ["cold-uncontrolled", "cold-claim-before-pf-page"],
        history: {
          initiallyControlled: false,
          docPage: "index.html",
          extraPage: null,
          reloadFirst: false,
          subMask: 0b0011,
          pBoot: 1,
          pKeep: 2,
          pClaim: 3,
          pLoad: 4,
          pPfPage: 5,
          pPfSubs: 6,
          pPfExtra: 7,
          pPfReload: 8,
        },
      },
      {
        name: "warm-controlled-single-fetch",
        enters: ["warm-controlled"],
        history: {
          initiallyControlled: true,
          docPage: "index.html",
          extraPage: null,
          reloadFirst: false,
          subMask: 0b1111,
          pBoot: 1,
          pKeep: 2,
          pClaim: 2,
          pLoad: 3,
          pPfPage: 4,
          pPfSubs: 5,
          pPfExtra: 6,
          pPfReload: 7,
        },
      },
      {
        name: "cold-pf-page-and-sub-before-claim",
        enters: ["cold-uncontrolled", "pf-page-before-claim", "pf-sub-before-claim", "extra-page", "live-reload"],
        history: {
          initiallyControlled: false,
          docPage: "docs/guide.html",
          extraPage: "other.html",
          reloadFirst: true,
          subMask: 0b1111,
          pBoot: 1,
          pKeep: 2,
          pPfPage: 3,
          pPfSubs: 4,
          pClaim: 8,
          pLoad: 5,
          pPfExtra: 6,
          pPfReload: 9,
        },
      },
      {
        name: "cold-keep-registered-before-boot",
        enters: ["cold-uncontrolled", "keep-before-boot"],
        history: {
          initiallyControlled: false,
          docPage: "index.html",
          extraPage: null,
          reloadFirst: false,
          subMask: 0b0101,
          pKeep: 1,
          pBoot: 2,
          pClaim: 3,
          pLoad: 4,
          pPfPage: 5,
          pPfSubs: 6,
          pPfExtra: 7,
          pPfReload: 8,
        },
      },
    ],
  },
  states: [
    "cold-uncontrolled",
    "warm-controlled",
    "cold-claim-before-pf-page",
    "pf-page-before-claim",
    "pf-sub-before-claim",
    "keep-before-boot",
    "extra-page",
    "live-reload",
  ],
  model: modelExpected,
  targets: [
    { name: "real", kind: "real", drive: driveReal },
    { name: "toy", kind: "toy", drive: driveToy },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "outcome") },
  check: (_plan, trace, expected) => {
    const actual = obsOf(trace, "outcome");
    if (!actual) return violation("client.parent-fetch-offline.law", "outcome", "missing outcome observation");
    if (actual.missingKeys.length)
      return violation(
        "client.parent-fetch-offline.law",
        "outcome",
        `online pages/assets missing from OFFLINE_CACHE: ${actual.missingKeys.join(", ")}`,
        { actual, expected }
      );
    if (actual.unexpectedKeys.length)
      return violation(
        "client.parent-fetch-offline.law",
        "outcome",
        `unexpected OFFLINE_CACHE keys (e.g. page cached without erga-page marker): ${actual.unexpectedKeys.join(", ")}`,
        { actual, expected }
      );
    if (!actual.prefetchStarted)
      return violation("client.parent-fetch-offline.law", "outcome", "boot() did not start speculative first-page prefetch", {
        actual,
        expected,
      });
    if (actual.warmDuplicateFirstPageFetch)
      return violation("client.parent-fetch-offline.law", "outcome", "warm controlled browser fetched initial page more than once", {
        actual,
        expected,
      });
    return differs("client.parent-fetch-offline.law", "outcome", actual, expected, "offline caching outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "drops-first-page-from-offline-cache",
      law: "client.parent-fetch-offline.law",
      difference: /missing from OFFLINE_CACHE/,
      history: "fcf2a27a-production-race-claim-before-pf-page",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? {
                ...o,
                value: { ...(o.value as OfflineOutcome), missingKeys: [keptAddress(`${APP}/d/abcd1234/files/index.html`)] },
              }
            : o
        ),
    },
    {
      name: "warm-duplicate-first-page-fetch",
      law: "client.parent-fetch-offline.law",
      difference: /fetched initial page more than once/,
      history: "warm-controlled-single-fetch",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as OfflineOutcome), warmDuplicateFirstPageFetch: true } } : o
        ),
    },
  ],
  determinism: true,
});
