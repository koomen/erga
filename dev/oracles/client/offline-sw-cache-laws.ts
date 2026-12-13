// Erga Oracle for Fix #5 Offline SW Caching & API Exclusions:
//   - client/inline/offline-sw.ts: /new, /scratch, /d/<id>/api/* (and auth/api/range/POST/bare doc files) are NEVER
//     intercepted or cached; /erga/room.js and /erga/steps.js stay network-first online; static /erga/* assets serve
//     stale-while-revalidate and refresh in background (respecting SIGNED_OUT); offline x-erga-reload returns error.

import { Arbitrary, Schema } from "effect";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import { serveLibrary } from "../../../server/pages/assets.ts";
import { keptAddress, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER, SIGNED_OUT } from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./offline-sw-protocol.ts";

const APP = "https://erga.example";

const BypassPathSchema = Schema.Literals([
  "/new",
  "/new/blank",
  "/scratch",
  "/d/abcd1234/api/start",
  "/d/abcd1234/api/undo",
  "/d/abcd1234/api/doc",
  "/d/abcd1234/export.zip",
  "/d/abcd1234/export.pdf",
  "/api/tools/ls",
  "/auth/logout",
  "/_edge/callback",
  "/erga-sw.js",
  "/erga-clear",
  "/d/abcd1234/files/style.css",
]);

const SwOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("bypass"), path: BypassPathSchema, method: Schema.Literals(["GET", "POST"]) }),
  Schema.Struct({
    t: Schema.Literal("shared"),
    path: Schema.Literals(["/erga/erga.css", "/erga/text.js", "/erga/fonts/body.woff2"]),
    redirected: Schema.Boolean,
    version: Schema.Literals(["v1", "v2", "v3"]),
    online: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("runtime"),
    path: Schema.Literals(["/erga/room.js", "/erga/steps.js"]),
    version: Schema.Literals(["v1", "v2", "v3"]),
    online: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("pfPage"),
    version: Schema.Literals(["v1", "v2"]),
    online: Schema.Boolean,
    reload: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("signOut"), out: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("lib304"),
    name: Schema.Literals(["text.js", "room.js", "steps.js"]),
    inm: Schema.Literals(["none", "exact", "weak", "list", "mismatch"]),
  }),
]);

const SwHistorySchema = Schema.Struct({
  ops: Schema.Array(SwOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
type SwHistory = typeof SwHistorySchema.Type;

interface SwStepResult {
  readonly idx: number;
  readonly op: string;
  readonly ok: boolean;
  readonly detail: string | null;
}

async function driveReal(plan: SwHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  const keys = ["self", "location", "fetch", "caches", "navigator", "indexedDB"] as const;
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

  let signedOut = false;
  Object.defineProperty(globalThis, "indexedDB", {
    value: { databases: async () => (signedOut ? [{ name: SIGNED_OUT }] : []) },
    configurable: true,
    writable: true,
  });

  let online = true;
  Object.defineProperty(globalThis, "navigator", {
    value: {
      get onLine() {
        return online;
      },
    },
    configurable: true,
    writable: true,
  });

  let nextNetBody = "v1";
  let nextRedirected = false;
  let networkCalls = 0;
  let holdNetwork: (() => void) | null = null;
  let networkGate: Promise<void> | null = null;
  const releaseHold = () => {
    const fn = holdNetwork;
    holdNetwork = null;
    networkGate = null;
    fn?.();
  };

  Object.defineProperty(globalThis, "fetch", {
    value: async () => {
      networkCalls++;
      if (!online) throw new TypeError("offline");
      if (networkGate) await networkGate;
      const res = new Response(nextNetBody, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      if (nextRedirected) Object.defineProperty(res, "redirected", { value: true });
      return res;
    },
    configurable: true,
    writable: true,
  });

  const listeners = new Map<string, ((e: any) => void)[]>();
  Object.defineProperty(globalThis, "self", {
    value: {
      addEventListener(type: string, fn: (e: any) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });

  offlineWorker();

  const dispatch = (req: Request): { responded: Promise<Response> | null; waits: Promise<unknown>[] } => {
    let responded: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    for (const fn of listeners.get("fetch") ?? []) {
      fn({
        request: req,
        respondWith(p: Promise<Response>) {
          responded = p;
        },
        waitUntil(p: Promise<unknown>) {
          waits.push(p);
        },
      });
    }
    return { responded, waits };
  };

  // Pure truth model of what OFFLINE_CACHE holds.
  const modelCache = new Map<string, string>();
  const results: SwStepResult[] = [];

  try {
    for (let idx = 0; idx < plan.ops.length; idx++) {
      const op = plan.ops[idx]!;
      let detail: string | null = null;

      if (op.t == "signOut") {
        signedOut = op.out;
        if (signedOut) {
          cacheStore.delete(OFFLINE_CACHE);
          modelCache.clear();
          observe("reach", "signed-out");
        }
      } else if (op.t == "bypass") {
        observe("reach", "bypass");
        const req = new Request(`${APP}${op.path}`, { method: op.method });
        const { responded, waits } = dispatch(req);
        if (responded != null || waits.length > 0) detail = `bypass path ${op.method} ${op.path} was intercepted by offlineWorker`;
        if (cacheStore.get(OFFLINE_CACHE)?.has(req.url)) detail = `bypass path ${op.path} appeared in OFFLINE_CACHE`;
      } else if (op.t == "shared") {
        online = op.online;
        nextNetBody = `${op.path}:${op.version}`;
        nextRedirected = op.redirected;
        const url = `${APP}${op.path}`;
        const hadCached = modelCache.get(url);

        if (hadCached != null && online) {
          // Hold network so we prove SWR answers immediately from cache BEFORE network returns!
          networkGate = new Promise<void>((r) => {
            holdNetwork = r;
          });
        }
        const callsBefore = networkCalls;
        const { responded, waits } = dispatch(new Request(url));
        if (!responded) {
          detail = `shared ${op.path} not intercepted`;
        } else {
          const res =
            hadCached != null && online
              ? await Promise.race([responded, new Promise<null>((r) => setTimeout(() => r(null), 30))])
              : await responded;
          if (!res) {
            detail = `shared SWR ${op.path} blocked on network instead of answering from cache`;
          } else if (hadCached != null) {
            // Immediate SWR hit (must NOT wait for held network!).
            const body = await res.text();
            if (body != hadCached) detail = `shared SWR ${op.path} returned ${body} expected cached ${hadCached}`;
            observe("reach", online ? "shared-swr-hit" : "shared-offline-hit");
            releaseHold();
            await Promise.all(waits);
            if (online) {
              if (networkCalls <= callsBefore) detail = `shared SWR ${op.path} did not revalidate in background`;
              if (!signedOut) {
                modelCache.set(url, nextNetBody);
                const updated = await cacheStore.get(OFFLINE_CACHE)?.get(url)?.clone().text();
                if (updated != nextNetBody) detail = `shared SWR ${op.path} failed to refresh cache to ${nextNetBody} (got ${updated})`;
              } else if (cacheStore.get(OFFLINE_CACHE)?.size) {
                detail = `shared SWR ${op.path} wrote to cache while signed out`;
              }
            }
          } else if (online) {
            const body = await res.text();
            if (res.status != 200 || body != nextNetBody || res.redirected)
              detail = `shared miss ${op.path} bad response status=${res.status} redirected=${res.redirected} body=${body}`;
            await Promise.all(waits);
            if (!signedOut) modelCache.set(url, nextNetBody);
            else if (cacheStore.get(OFFLINE_CACHE)?.size) detail = `shared miss ${op.path} wrote to cache while signed out`;
            observe("reach", "shared-miss-online");
          } else {
            if (res.type != "error") detail = `shared offline miss ${op.path} expected error response, got ${res.status}`;
            observe("reach", "shared-offline-miss");
          }
        }
        releaseHold();
      } else if (op.t == "runtime") {
        online = op.online;
        nextNetBody = `${op.path}:${op.version}`;
        nextRedirected = false;
        const url = `${APP}${op.path}`;
        const hadCached = modelCache.get(url);
        const { responded, waits } = dispatch(new Request(url));
        if (!responded) detail = `runtime ${op.path} not intercepted`;
        else {
          const res = await responded;
          await Promise.all(waits);
          if (online) {
            const body = await res.text();
            // Network-first: online MUST ALWAYS return the fresh network version, never stale cache!
            if (body != nextNetBody) detail = `runtime ${op.path} online returned stale ${body} expected ${nextNetBody}`;
            if (!signedOut) modelCache.set(url, nextNetBody);
            observe("reach", "runtime-network-first");
          } else if (hadCached != null) {
            const body = await res.text();
            if (body != hadCached) detail = `runtime ${op.path} offline returned ${body} expected ${hadCached}`;
            observe("reach", "runtime-offline-fallback");
          } else if (res.type != "error") {
            detail = `runtime ${op.path} offline miss expected error`;
          }
        }
      } else if (op.t == "pfPage") {
        online = op.online;
        nextNetBody = `<h1>${op.version}</h1>`;
        nextRedirected = false;
        const url = `${APP}/d/abcd1234/files/index.html`;
        const key = keptAddress(url);
        const hadCached = modelCache.get(key);
        const headers: Record<string, string> = { [PF_HEADER]: "1", [PAGE_HEADER]: "1", ...(op.reload ? { "x-erga-reload": "1" } : {}) };
        const { responded, waits } = dispatch(new Request(url, { headers }));
        if (!responded) detail = "pfPage not intercepted";
        else {
          const res = await responded;
          await Promise.all(waits);
          if (online) {
            const body = await res.text();
            if (body != nextNetBody) detail = `pfPage online returned ${body} expected ${nextNetBody}`;
            if (!signedOut) modelCache.set(key, nextNetBody);
          } else if (op.reload) {
            if (res.type != "error") detail = `offline x-erga-reload returned ${res.status} instead of network error`;
            observe("reach", "offline-reload-refused");
          } else if (hadCached != null) {
            const body = await res.text();
            if (body != hadCached) detail = `pfPage offline returned ${body} expected ${hadCached}`;
            observe("reach", "pf-page-offline-hit");
          }
        }
      } else if (op.t == "lib304") {
        const base = serveLibrary(op.name);
        const etag = base.headers.etag ?? "";
        const inmValue =
          op.inm == "exact"
            ? etag
            : op.inm == "weak"
              ? `W/${etag}`
              : op.inm == "list"
                ? `"other", W/${etag}`
                : op.inm == "mismatch"
                  ? '"stale-etag"'
                  : null;
        const req = inmValue
          ? new Request(`${APP}/erga/${op.name}`, { headers: { "If-None-Match": inmValue } })
          : new Request(`${APP}/erga/${op.name}`);
        const res = serveLibrary(op.name, req);
        const want304 = op.inm == "exact" || op.inm == "weak" || op.inm == "list";
        if (res.status != (want304 ? 304 : 200))
          detail = `serveLibrary(${op.name}, ${op.inm}) status=${res.status} expected=${want304 ? 304 : 200}`;
        else if (res.headers.etag != etag) detail = `serveLibrary(${op.name}) ETag mismatch`;
        observe("reach", want304 ? "lib-304" : "lib-200");
      }

      results.push({ idx, op: op.t, ok: detail == null, detail });
    }
    observe("results", results);
  } finally {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
}

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint == cp)?.value as SwStepResult[] | undefined;

defineOracle<SwHistory, SwHistory, null>({
  id: "client.offline-sw-cache",
  owns: ["client/inline/offline-sw.ts", "server/pages/assets.ts"],
  law: {
    id: "client.offline-sw-cache.law",
    statement:
      "offline-sw never intercepts /new, /scratch, /d/<id>/api/*, /d/<id>/export.zip, /d/<id>/export.pdf, or bare doc files; /erga/room.js and /erga/steps.js stay network-first online; static /erga/* assets serve SWR and refresh in background (never writing while signed out); offline x-erga-reload fails closed; serveLibrary answers 304 iff If-None-Match matches.",
    authority: "client/inline/offline-sw.ts, server/pages/assets.ts",
  },
  arbitrary: Arbitrary.schema(SwHistorySchema),
  histories: {
    fixedSeeds: [601, 602],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "swr-bypass-runtime-reload-and-lib304",
        enters: [
          "bypass",
          "shared-miss-online",
          "shared-swr-hit",
          "shared-offline-hit",
          "shared-offline-miss",
          "runtime-network-first",
          "runtime-offline-fallback",
          "pf-page-offline-hit",
          "offline-reload-refused",
          "signed-out",
          "lib-304",
          "lib-200",
        ],
        history: {
          ops: [
            { t: "bypass", path: "/new", method: "GET" },
            { t: "bypass", path: "/scratch", method: "GET" },
            { t: "bypass", path: "/d/abcd1234/api/start", method: "GET" },
            { t: "bypass", path: "/d/abcd1234/api/undo", method: "GET" },
            { t: "bypass", path: "/d/abcd1234/export.zip", method: "GET" },
            { t: "bypass", path: "/d/abcd1234/export.pdf", method: "GET" },
            { t: "bypass", path: "/d/abcd1234/files/style.css", method: "GET" },
            { t: "shared", path: "/erga/erga.css", redirected: true, version: "v1", online: true },
            { t: "shared", path: "/erga/erga.css", redirected: true, version: "v2", online: true },
            { t: "shared", path: "/erga/erga.css", redirected: false, version: "v3", online: false },
            { t: "shared", path: "/erga/text.js", redirected: false, version: "v1", online: false },
            { t: "runtime", path: "/erga/room.js", version: "v1", online: true },
            { t: "runtime", path: "/erga/room.js", version: "v2", online: true },
            { t: "runtime", path: "/erga/room.js", version: "v3", online: false },
            { t: "runtime", path: "/erga/steps.js", version: "v1", online: true },
            { t: "runtime", path: "/erga/steps.js", version: "v2", online: true },
            { t: "pfPage", version: "v1", online: true, reload: false },
            { t: "pfPage", version: "v2", online: false, reload: false },
            { t: "pfPage", version: "v2", online: false, reload: true },
            { t: "signOut", out: true },
            { t: "shared", path: "/erga/erga.css", redirected: false, version: "v3", online: true },
            { t: "lib304", name: "room.js", inm: "none" },
            { t: "lib304", name: "room.js", inm: "weak" },
            { t: "lib304", name: "text.js", inm: "list" },
            { t: "lib304", name: "steps.js", inm: "mismatch" },
          ],
        },
      },
    ],
  },
  states: [
    "bypass",
    "shared-miss-online",
    "shared-swr-hit",
    "shared-offline-hit",
    "shared-offline-miss",
    "runtime-network-first",
    "runtime-offline-fallback",
    "pf-page-offline-hit",
    "offline-reload-refused",
    "signed-out",
    "lib-304",
    "lib-200",
  ],
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveReal }],
  check: (_plan, trace) => {
    const res = obsOf(trace, "results");
    if (!res) return violation("client.offline-sw-cache.law", "results", "missing results");
    const bad = res.find((r) => !r.ok);
    if (bad)
      return violation("client.offline-sw-cache.law", `op[${bad.idx}]:${bad.op}`, bad.detail ?? "failed", { actual: bad, expected: null });
    return differs("client.offline-sw-cache.law", "count", res.length, res.length) ?? pass;
  },
  calibrations: [
    {
      name: "intercepts-doc-api-start",
      law: "client.offline-sw-cache.law",
      difference: /bypass path GET \/d\/abcd1234\/api\/start/,
      history: "swr-bypass-runtime-reload-and-lib304",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "results"
            ? {
                ...o,
                value: [
                  { idx: 2, op: "bypass", ok: false, detail: "bypass path GET /d/abcd1234/api/start was intercepted by offlineWorker" },
                ],
              }
            : o
        ),
    },
  ],
  determinism: true,
});
