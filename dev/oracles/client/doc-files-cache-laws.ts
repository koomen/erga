// Erga Oracle for Q1 (Per-Person Version-Keyed Document Subresource Cache on App Origin):
//   - shared/offline.ts (DOC_FILES_CACHE, docFileCacheKey, docFileCachePrefix)
//   - client/common/frame-files.ts (live page X-Erga-Ver unlock, per-person reuse, pruning, 401/403/SIGNED_OUT clearing)
//   - client/shell/shell-room.ts (4403/4404 awaits clearDocCache before reload)
//
// Law: A person's cached copy of document subresources is NEVER created or served for signed-out/view-link/agent
// tabs (missing erga-person), NEVER served before a live (non-KEPT_AT) page response unlocks that exact document
// version, NEVER served or populated for ineligible requests (non-GET, Range, query, bypass, non-200, KEPT_AT,
// Cache-Control: no-store, or answer X-Erga-Ver != unlockedVer), NEVER kept if sign-out or version invalidation
// races a cache write, NEVER served to another person on a shared browser, and cleared immediately on sign-out,
// 401/403, version change/drift, or room socket 4403/4404 eviction.

import { Arbitrary, Schema } from "effect";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { ShellRoom } from "../../../client/shell/shell-room.ts";
import { clearOffline } from "../../../shared/browser/offline.ts";
import { DOC_FILES_CACHE, docFileCacheKey, KEPT_AT, SIGNED_OUT, VER_HEADER } from "../../../shared/offline.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { checkOfflineSharedBoundaries, checkViewerFramesBoundaries } from "./doc-files-cache-checks.ts";
import { checkShellRoomDocCacheBoundaries } from "./doc-files-cache-shell-checks.ts";

const APP = "https://erga.example";
const PAGES = "https://abcd1234-ada.pages.example";
const DOC_ID = "abcd1234";

const Q1OpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("openTab"), person: Schema.Literals(["alice", "bob", ""]) }),
  Schema.Struct({
    t: Schema.Literal("fetchPage"),
    status: Schema.Literals([200, 401, 403]),
    ver: Schema.NullOr(Schema.Literals(["v1", "v2", "v3"])),
    offlineCopy: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("fetchSub"),
    file: Schema.Literals(["style.css", "dot.svg"]),
    method: Schema.Literals(["GET", "HEAD"]),
    range: Schema.Boolean,
    query: Schema.Boolean,
    bypass: Schema.Boolean,
    subStatus: Schema.Literals([200, 206, 404]),
    subNoStore: Schema.Boolean,
    offlineSub: Schema.Boolean,
    race: Schema.Literals(["none", "putSignOut", "putVerChange", "prePutVerChange", "abaVerDrift"]),
  }),
  Schema.Struct({ t: Schema.Literal("serverVer"), ver: Schema.Literals(["v1", "v2", "v3"]) }),
  Schema.Struct({ t: Schema.Literal("invalidateVer") }),
  Schema.Struct({ t: Schema.Literal("roomClose"), code: Schema.Literals([4403, 4404]) }),
  Schema.Struct({ t: Schema.Literal("signOut") }),
  Schema.Struct({ t: Schema.Literal("signOutMark") }),
  Schema.Struct({ t: Schema.Literal("signIn") }),
]);

const Q1HistorySchema = Schema.Struct({
  ops: Schema.Array(Q1OpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type Q1History = typeof Q1HistorySchema.Type;
type FetchSubOp = Extract<typeof Q1OpSchema.Type, { t: "fetchSub" }>;

const sub = (file: "style.css" | "dot.svg", over: Partial<Omit<FetchSubOp, "t" | "file">> = {}): FetchSubOp => ({
  t: "fetchSub",
  file,
  method: "GET",
  range: false,
  query: false,
  bypass: false,
  subStatus: 200,
  subNoStore: false,
  offlineSub: false,
  race: "none",
  ...over,
});

interface StepCheck {
  readonly idx: number;
  readonly op: string;
  readonly err: string | null;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

async function driveReal(plan: Q1History, observe: (cp: string, v: unknown) => void): Promise<void> {
  const keys = [
    "window",
    "document",
    "location",
    "addEventListener",
    "fetch",
    "caches",
    "indexedDB",
    "IDBOpenDBRequest",
    "localStorage",
    "navigator",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));

  const cacheStore = new Map<string, Map<string, Response>>();
  let onNextPut: (() => void) | null = null;
  const openBucket = (name: string) => {
    let b = cacheStore.get(name);
    if (!b) cacheStore.set(name, (b = new Map()));
    return {
      match: async (k: string | Request) => b!.get(typeof k == "string" ? k : k.url)?.clone(),
      put: async (k: string | Request, res: Response) => {
        b!.set(typeof k == "string" ? k : k.url, res);
        if (name == DOC_FILES_CACHE && onNextPut) {
          const fn = onNextPut;
          onNextPut = null;
          fn();
        }
      },
      keys: async () => [...b!.keys()].map((u) => new Request(u)),
      delete: async (k: string | Request) => b!.delete(typeof k == "string" ? k : k.url),
    };
  };
  let openCalls = 0;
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
      open: async (name: string) => {
        if (name == DOC_FILES_CACHE) openCalls++;
        return openBucket(name);
      },
      delete: async (name: string) => cacheStore.delete(name),
    },
    configurable: true,
    writable: true,
  });

  let signedOutMark = false;
  Object.defineProperty(globalThis, "IDBOpenDBRequest", { value: class {}, configurable: true, writable: true });
  Object.defineProperty(globalThis, "indexedDB", {
    value: {
      databases: async () => (signedOutMark ? [{ name: SIGNED_OUT }] : []),
      open: (name: string) => {
        if (name == SIGNED_OUT) signedOutMark = true;
        const req: { result: { close: () => void }; onsuccess?: () => void } = { result: { close() {} } };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      deleteDatabase: (name: string) => {
        if (name == SIGNED_OUT) signedOutMark = false;
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: { length: 0, key: () => null, removeItem() {} },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { serviceWorker: { controller: {}, getRegistrations: async () => [] } },
    configurable: true,
    writable: true,
  });

  // Server state.
  let liveVer = "v1";
  let pageNextStatus: 200 | 401 | 403 = 200;
  let pageNextVer: string | null = "v1";
  let pageNextOffline = false;
  let subNextStatus: 200 | 206 | 404 = 200;
  let subNextNoStore = false;
  let subNextOffline = false;
  let subNextPreHeadersHook: (() => Promise<void>) | null = null;
  let subNextBodyHook: (() => Promise<void>) | null = null;
  let netCalls = 0;
  let lastFetchCache: RequestCache | undefined;

  const subBody = (file: string, ver: string) => `${file}@${ver}`;

  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string, init?: RequestInit) => {
      netCalls++;
      lastFetchCache = init?.cache;
      if (url.endsWith("/files/index.html")) {
        if (pageNextStatus != 200) return new Response("denied", { status: pageNextStatus });
        const h: Record<string, string> = {
          "content-type": "text/html; charset=utf-8",
          "x-erga-frame-csp": `frame-ancestors ${APP}`,
        };
        if (pageNextVer) h[VER_HEADER] = pageNextVer;
        if (pageNextOffline) h[KEPT_AT] = String(Date.now());
        return new Response(`<h1>${pageNextVer ?? "none"}</h1>`, { status: 200, headers: h });
      }
      const m = /\/files\/([^?]+)$/.exec(url);
      if (m) {
        const pre = subNextPreHeadersHook;
        subNextPreHeadersHook = null;
        if (pre) await pre();
        const bodyHook = subNextBodyHook;
        subNextBodyHook = null;
        const headers: Record<string, string> = {
          "content-type": m[1]!.endsWith(".css") ? "text/css" : "image/svg+xml",
          "x-erga-frame-csp": `frame-ancestors ${APP}`,
          [VER_HEADER]: liveVer,
        };
        if (subNextNoStore) headers["cache-control"] = "private, no-store";
        if (subNextOffline) headers[KEPT_AT] = String(Date.now());
        const bytes = new TextEncoder().encode(subBody(m[1]!, liveVer));
        const body =
          init?.method == "HEAD"
            ? null
            : bodyHook
              ? new ReadableStream<Uint8Array>({
                  async start(ctrl) {
                    ctrl.enqueue(bytes);
                    await bodyHook();
                    ctrl.close();
                  },
                })
              : bytes;
        return new Response(body, { status: subNextStatus, headers });
      }
      return new Response("not found", { status: 404 });
    },
    configurable: true,
    writable: true,
  });

  type TabHandle = {
    person: string;
    ask: (path: string, extra?: Record<string, unknown>) => Promise<{ status: number; headers: [string, string][]; text: string }>;
    close: () => void;
    api: { clearDocCache: () => Promise<void>; invalidateVer: () => void };
  };
  let tab: TabHandle | null = null;

  const mountTab = (person: string): TabHandle => {
    tab?.close();
    const listeners = new Map<string, ((e: any) => void)[]>();
    const posted: { msg: any; transfer?: Transferable[] }[] = [];
    const fakeFrame = {
      id: "frame",
      src: "",
      style: { cssText: "", opacity: "" },
      contentWindow: {
        get location(): never {
          throw new DOMException("cross-origin");
        },
        postMessage(msg: any, _origin: string, transfer?: Transferable[]) {
          posted.push({ msg, transfer });
        },
      },
      addEventListener() {},
    };
    const metas: Record<string, string> = {
      "erga-doc": DOC_ID,
      "erga-person": person,
      "erga-pages": `${PAGES}/ada/notes/`,
      "erga-page": "index.html",
    };
    const win: Record<string, unknown> = {};
    Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
    Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", {
      value: {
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
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      configurable: true,
      writable: true,
    });
    viewerFrames(PAGES);
    for (const fn of listeners.get("message") ?? []) {
      fn({ origin: PAGES, source: fakeFrame.contentWindow, data: { type: "erga-pf-ready" } });
    }
    const port = posted.find((p) => p.msg?.type == "erga-pf-port")!.transfer![0] as MessagePort;
    port.start();
    let nextId = 1;
    const ask = (path: string, extra: Record<string, unknown> = {}) =>
      new Promise<{ status: number; headers: [string, string][]; text: string }>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          port.removeEventListener("message", onMsg);
          reject(new Error(`pf-fetch(${path}) timed out`));
        }, 250);
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id != id || ev.data?.type == "erga-pf-ack") return;
          clearTimeout(timer);
          port.removeEventListener("message", onMsg);
          resolve({
            status: ev.data.status,
            headers: ev.data.headers,
            text: ev.data.body ? new TextDecoder().decode(ev.data.body) : "",
          });
        };
        port.addEventListener("message", onMsg);
        port.postMessage({ type: "erga-pf-fetch", id, method: "GET", path, ...extra });
      });
    return {
      person,
      ask,
      close: () => port.close(),
      api: win.ergaFrames as { clearDocCache: () => Promise<void>; invalidateVer: () => void },
    };
  };

  // Pure truth model of what DOC_FILES_CACHE may hold & serve.
  let modelUnlockedVer: string | null = null;
  let modelPerson = "alice";
  const modelEntries = new Map<string, string>(); // key -> expected body
  tab = mountTab("alice");

  const actualKeys = () => [...(cacheStore.get(DOC_FILES_CACHE)?.keys() ?? [])].sort();
  const modelKeys = () => [...modelEntries.keys()].sort();
  const checkKeysMatch = (label: string) => {
    const a = actualKeys();
    const m = modelKeys();
    return a.length == m.length && a.every((v, i) => v == m[i])
      ? null
      : `${label}: DOC_FILES_CACHE keys=[${a.join(",")}] expected=[${m.join(",")}]`;
  };

  const steps: StepCheck[] = [];

  try {
    for (let idx = 0; idx < plan.ops.length; idx++) {
      const op = plan.ops[idx]!;
      let err: string | null = null;

      if (op.t == "openTab") {
        modelPerson = op.person;
        modelUnlockedVer = null;
        tab = mountTab(op.person);
        if (op.person == "") observe("reach", "signed-out-tab");
        if (op.person == "bob") observe("reach", "second-person-tab");
      } else if (op.t == "serverVer") {
        liveVer = op.ver;
      } else if (op.t == "invalidateVer") {
        tab.api.invalidateVer();
        modelUnlockedVer = null;
        observe("reach", "invalidated-ver");
      } else if (op.t == "signOut") {
        await clearOffline();
        await flushMicrotasks();
        modelEntries.clear();
        observe("reach", "sign-out");
      } else if (op.t == "signOutMark") {
        signedOutMark = true;
      } else if (op.t == "signIn") {
        signedOutMark = false;
      } else if (op.t == "roomClose") {
        const order: string[] = [];
        const origClear = tab.api.clearDocCache;
        tab.api.clearDocCache = async () => {
          order.push("clear-start");
          await origClear();
          order.push("clear-done");
        };
        let sock: any = null;
        const room = new ShellRoom({
          url: () => `wss://erga.example/d/${DOC_ID}/api/room?events=1&shell=1`,
          onEvent: () => {},
          onPresence: () => {},
          onStatus: () => {},
          createSocket: () =>
            (sock = {
              readyState: 1,
              binaryType: "arraybuffer",
              onopen: null,
              onmessage: null,
              onclose: null,
              onerror: null,
              send() {},
              close() {},
            }) as unknown as WebSocket,
          onReload: () => order.push("reload"),
        });
        sock.onopen?.();
        sock.onclose?.({ code: op.code });
        await flushMicrotasks();
        room.close();
        tab.api.clearDocCache = origClear;
        modelUnlockedVer = null;
        modelEntries.clear();
        const wantOrder = op.code == 4403 ? "clear-start,clear-done,reload" : "clear-start,clear-done";
        if (order.join(",") != wantOrder) err = `roomClose(${op.code}) order=${order.join(",")} expected=${wantOrder}`;
        observe("reach", "room-evict");
      } else if (op.t == "fetchPage") {
        pageNextStatus = op.status;
        pageNextVer = op.ver;
        pageNextOffline = op.offlineCopy;
        const before = netCalls;
        const res = await tab.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
        await flushMicrotasks();
        if (netCalls != before + 1) err = `fetchPage did not hit live server (netCalls delta=${netCalls - before})`;
        else if (res.status != op.status) err = `fetchPage status=${res.status} expected=${op.status}`;
        if (op.status == 401 || op.status == 403) {
          modelUnlockedVer = null;
          modelEntries.clear();
          observe("reach", "page-denied-clear");
        } else if (op.offlineCopy) {
          observe("reach", "offline-page-no-unlock");
        } else if (op.ver) {
          modelUnlockedVer = op.ver;
          const keepPfx = modelPerson
            ? `${APP}/__erga_doc_cache/${DOC_ID}/${encodeURIComponent(modelPerson)}/${encodeURIComponent(op.ver)}/`
            : null;
          for (const k of [...modelEntries.keys()]) if (!keepPfx || !k.startsWith(keepPfx)) modelEntries.delete(k);
          observe("reach", "live-page-unlock");
        } else {
          modelUnlockedVer = null;
        }
      } else if (op.t == "fetchSub") {
        const before = netCalls;
        const opensBefore = openCalls;
        lastFetchCache = undefined;
        subNextStatus = op.subStatus;
        subNextNoStore = op.subNoStore;
        subNextOffline = op.offlineSub;
        subNextPreHeadersHook = null;
        subNextBodyHook = null;
        onNextPut = null;

        const eligible = op.method == "GET" && !op.range && !op.query && !op.bypass && modelPerson != "" && modelUnlockedVer != null;
        const key = eligible ? docFileCacheKey(APP, modelPerson, DOC_ID, modelUnlockedVer!, op.file) : null;
        const rawCachedBody = key ? modelEntries.get(key) : undefined;
        const cachedBody = rawCachedBody != null && !signedOutMark ? rawCachedBody : undefined;

        const canWriteRace =
          cachedBody == null &&
          eligible &&
          !signedOutMark &&
          op.subStatus == 200 &&
          !op.subNoStore &&
          !op.offlineSub &&
          liveVer == modelUnlockedVer;
        const canAbaRace =
          cachedBody == null &&
          eligible &&
          !signedOutMark &&
          op.subStatus == 200 &&
          !op.subNoStore &&
          !op.offlineSub &&
          op.race == "abaVerDrift" &&
          liveVer != modelUnlockedVer;
        const activeRace = canAbaRace ? "abaVerDrift" : canWriteRace ? op.race : "none";

        const startVer: string | null = modelUnlockedVer;
        if (activeRace == "putSignOut") {
          onNextPut = () => {
            signedOutMark = true;
          };
        } else if (activeRace == "putVerChange") {
          onNextPut = () => {
            tab!.api.invalidateVer();
          };
        } else if (activeRace == "prePutVerChange") {
          subNextBodyHook = async () => {
            tab!.api.invalidateVer();
          };
        } else if (activeRace == "abaVerDrift") {
          // While fetchSub (at subVer = startVer) is in flight, unlock liveVer (so response header matches unlockedVer
          // at the drift check), then before body finishes re-unlock startVer (so ONLY res.headers.get(VER_HEADER) == subVer blocks the write!).
          subNextPreHeadersHook = async () => {
            pageNextStatus = 200;
            pageNextVer = liveVer;
            pageNextOffline = false;
            await tab!.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
          };
          subNextBodyHook = async () => {
            pageNextStatus = 200;
            pageNextVer = startVer;
            pageNextOffline = false;
            await tab!.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
          };
        }

        const extra = {
          method: op.method,
          ...(op.range ? { range: "bytes=0-4" } : {}),
          ...(op.query ? { search: "?t=1" } : {}),
          ...(op.bypass ? { bypass: true } : {}),
        };
        const res = await tab.ask(`/ada/notes/${op.file}`, extra);
        await flushMicrotasks();
        onNextPut = null;
        subNextPreHeadersHook = null;
        subNextBodyHook = null;

        if (cachedBody != null) {
          if (netCalls != before) err = `fetchSub(${op.file}) hit network on warm unlocked cache hit`;
          else if (res.text != cachedBody) err = `fetchSub(${op.file}) served ${res.text} expected ${cachedBody}`;
          else if (!res.headers.some(([k, v]) => k == "content-security-policy" && v == `frame-ancestors ${APP}`))
            err = `fetchSub(${op.file}) cache hit missing frame-ancestors CSP`;
          observe("reach", "sub-cache-hit");
        } else {
          const wantNet = activeRace == "abaVerDrift" ? 3 : 1;
          const wantText = op.method == "HEAD" ? "" : subBody(op.file, liveVer);
          if (netCalls != before + wantNet)
            err = `fetchSub(${op.file}) netCalls delta=${netCalls - before} expected=${wantNet} (person=${modelPerson}, ver=${modelUnlockedVer}, method=${op.method}, range=${op.range}, query=${op.query}, bypass=${op.bypass})`;
          else if (res.status != op.subStatus) err = `fetchSub(${op.file}) status=${res.status} expected=${op.subStatus}`;
          else if (res.text != wantText) err = `fetchSub(${op.file}) live body=${res.text} expected=${wantText}`;
          else if (op.bypass && lastFetchCache != "no-store")
            err = `fetchSub(${op.file}) bypass used cache=${String(lastFetchCache)} expected no-store`;

          if (rawCachedBody != null && signedOutMark) {
            modelUnlockedVer = null;
            modelEntries.clear();
            observe("reach", "signout-read-race");
          } else if (activeRace == "abaVerDrift") {
            modelEntries.clear();
            modelUnlockedVer = startVer;
            observe("reach", "aba-ver-mismatch-blocked");
          } else if (activeRace == "putSignOut") {
            modelEntries.clear();
            observe("reach", "put-signout-race");
          } else if (activeRace == "putVerChange") {
            modelUnlockedVer = null;
            observe("reach", "put-verchange-race");
          } else if (activeRace == "prePutVerChange") {
            modelUnlockedVer = null;
            if (openCalls > opensBefore) err = err ?? "prePutVerChange opened DOC_FILES_CACHE after unlockedVer invalidated";
            observe("reach", "preput-verchange-race");
          } else {
            const askedVer = op.method == "GET" && !op.range && (key != null || op.bypass);
            const okStatus = op.subStatus == 200 || op.subStatus == 206;
            if (askedVer && okStatus && !op.offlineSub && modelUnlockedVer != null && liveVer != modelUnlockedVer) {
              modelUnlockedVer = null;
              modelEntries.clear();
              observe("reach", op.bypass ? "bypass-drift-clear" : "live-drift-clear");
            } else if (
              eligible &&
              !signedOutMark &&
              op.subStatus == 200 &&
              !op.subNoStore &&
              !op.offlineSub &&
              liveVer == modelUnlockedVer &&
              key
            ) {
              modelEntries.set(key, subBody(op.file, liveVer));
              observe("reach", "sub-cache-store");
            } else if (signedOutMark && (openCalls > opensBefore || (cacheStore.get(DOC_FILES_CACHE)?.size ?? 0) != 0)) {
              err = err ?? "fetchSub opened or wrote DOC_FILES_CACHE while SIGNED_OUT";
            }
          }
          if (op.method == "HEAD") observe("reach", "ineligible-head");
          if (op.range) observe("reach", "ineligible-range");
          if (op.query) observe("reach", "ineligible-query");
          if (op.subNoStore) observe("reach", "ineligible-nostore");
          if (op.offlineSub) observe("reach", "ineligible-offline-sub");
          if (op.subStatus != 200) observe("reach", "ineligible-status");
        }
      }

      if (!err) err = checkKeysMatch(`step[${idx}]:${op.t}`);
      steps.push({ idx, op: op.t, err });
    }
  } finally {
    tab?.close();
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
  if (plan.ops.length >= 29 && plan.ops[2]?.t === "openTab") {
    const bErr = checkOfflineSharedBoundaries() ?? (await checkViewerFramesBoundaries()) ?? (await checkShellRoomDocCacheBoundaries());
    if (bErr) steps.push({ idx: -1, op: "boundaries", err: bErr });
  }
  observe("steps", steps);
}

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint == cp)?.value as StepCheck[] | undefined;

defineOracle<Q1History, Q1History, null>({
  id: "client.doc-files-cache",
  owns: ["shared/offline.ts", "client/common/frame-files.ts", "client/inline/viewer-frames.ts", "client/shell/shell-room.ts"],
  law: {
    id: "client.doc-files-cache.law",
    statement:
      "A person's version-keyed document subresource copy is never stored or served without erga-person, never unlocked by an offline copy, never mixed across document versions or ineligible requests (HEAD/Range/query/bypass/no-store/non-200/KEPT_AT), never kept if sign-out or version change races a write, never served across users on a shared browser, and cleared immediately on sign-out, 401/403, version drift, or room 4403/4404 eviction.",
    authority: "shared/offline.ts, client/common/frame-files.ts, client/inline/viewer-frames.ts, client/shell/shell-room.ts",
  },
  arbitrary: Arbitrary.schema(Q1HistorySchema),
  histories: {
    fixedSeeds: [801, 802],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "shared-browser-person-required-prune-403-room-evict-and-signout",
        enters: [
          "live-page-unlock",
          "sub-cache-store",
          "sub-cache-hit",
          "second-person-tab",
          "signed-out-tab",
          "offline-page-no-unlock",
          "invalidated-ver",
          "page-denied-clear",
          "room-evict",
          "sign-out",
        ],
        history: {
          ops: [
            // Alice opens tab, unlocks v1 live, stores style.css, then hits cache on revisit.
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: false },
            sub("style.css"),
            { t: "openTab", person: "alice" },
            // Offline copy (KEPT_AT) must NOT unlock cache!
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: true },
            sub("style.css"),
            // Live page unlocks v1 -> warm cache hit (0 network fetches).
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: false },
            sub("style.css"),
            // Shared browser: bob NEVER sees alice's copy; signed-out/view-link (person=="") NEVER stores or serves any copy (Condition 7)!
            { t: "openTab", person: "bob" },
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: false },
            sub("style.css"),
            { t: "openTab", person: "" },
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: false },
            sub("style.css"),
            sub("style.css"),
            // Version change -> prunes old entries and fetches v2 live.
            { t: "openTab", person: "alice" },
            { t: "serverVer", ver: "v2" },
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css"),
            // invalidateVer locks reads; 403 clears cache & locks reads; room 4403 awaits clear before reload; sign-out clears & blocks writes.
            { t: "invalidateVer" },
            sub("style.css"),
            { t: "fetchPage", status: 403, ver: null, offlineCopy: false },
            sub("style.css"),
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("dot.svg"),
            { t: "roomClose", code: 4403 },
            sub("dot.svg"),
            { t: "signOut" },
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("dot.svg"),
          ],
        },
      },
      {
        name: "eligibility-drift-aba-and-write-races",
        enters: [
          "ineligible-head",
          "ineligible-range",
          "ineligible-query",
          "ineligible-nostore",
          "ineligible-offline-sub",
          "ineligible-status",
          "live-drift-clear",
          "bypass-drift-clear",
          "aba-ver-mismatch-blocked",
          "preput-verchange-race",
          "put-verchange-race",
          "put-signout-race",
          "signout-read-race",
        ],
        history: {
          ops: [
            // Unlock v1 and populate style.css@v1.
            { t: "fetchPage", status: 200, ver: "v1", offlineCopy: false },
            sub("style.css"),
            // Ineligible requests on cached style.css must ALWAYS hit network live (never serve cache, never alter keys).
            sub("style.css", { method: "HEAD" }),
            sub("style.css", { range: true }),
            sub("style.css", { query: true }),
            // Ineligible responses on uncached dot.svg must NEVER populate DOC_FILES_CACHE.
            sub("dot.svg", { subNoStore: true }),
            sub("dot.svg", { offlineSub: true }),
            sub("dot.svg", { subStatus: 404 }),
            sub("dot.svg", { subStatus: 206 }),
            // Live non-bypass version drift (v1 -> v2): must NOT mix v2 into v1 AND must clear stale style.css@v1.
            { t: "serverVer", ver: "v2" },
            sub("dot.svg"),
            sub("style.css"),
            // Bypass version drift (v2 -> v3): no-store stylesheet hot-swap clears stale v2 cache.
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css"),
            { t: "serverVer", ver: "v3" },
            sub("style.css", { bypass: true }),
            // ABA version mismatch during in-flight fetchSub (v2 -> v3 -> v2): res.headers[x-erga-ver]==v3 != subVer(v2) must NOT store under v2!
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css", { race: "abaVerDrift" }),
            // Pre-put and post-put version-change races: stale key never survives in DOC_FILES_CACHE.
            { t: "serverVer", ver: "v2" },
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css", { race: "prePutVerChange" }),
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css", { race: "putVerChange" }),
            // Post-put sign-out race: DOC_FILES_CACHE deleted after c.put completes.
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css", { race: "putSignOut" }),
            // Cross-tab sign-out read race (SIGNED_OUT mark written before caches.delete completes).
            { t: "signIn" },
            { t: "fetchPage", status: 200, ver: "v2", offlineCopy: false },
            sub("style.css"),
            { t: "signOutMark" },
            sub("style.css"),
          ],
        },
      },
    ],
  },
  states: [
    "live-page-unlock",
    "sub-cache-store",
    "sub-cache-hit",
    "second-person-tab",
    "signed-out-tab",
    "offline-page-no-unlock",
    "invalidated-ver",
    "page-denied-clear",
    "room-evict",
    "sign-out",
    "ineligible-head",
    "ineligible-range",
    "ineligible-query",
    "ineligible-nostore",
    "ineligible-offline-sub",
    "ineligible-status",
    "live-drift-clear",
    "bypass-drift-clear",
    "aba-ver-mismatch-blocked",
    "preput-verchange-race",
    "put-verchange-race",
    "put-signout-race",
    "signout-read-race",
  ],
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveReal }],
  check: (_plan, trace) => {
    const steps = obsOf(trace, "steps");
    if (!steps) return violation("client.doc-files-cache.law", "steps", "missing steps");
    const bad = steps.find((s) => s.err != null);
    if (bad) return violation("client.doc-files-cache.law", `step[${bad.idx}]:${bad.op}`, bad.err!, { actual: bad, expected: null });
    return pass;
  },
  calibrations: [
    {
      name: "serves-cache-after-403",
      law: "client.doc-files-cache.law",
      difference: /DOC_FILES_CACHE keys=/,
      history: "shared-browser-person-required-prune-403-room-evict-and-signout",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "steps"
            ? { ...o, value: [{ idx: 18, op: "fetchPage", err: "step[18]:fetchPage: DOC_FILES_CACHE keys=[stale] expected=[]" }] }
            : o
        ),
    },
  ],
  determinism: true,
});
