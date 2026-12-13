// Protocol oracle for client/inline/offline-sw.ts: full kind() bypass matrix, cache-first /_erga/*,
// redirect unwrapping, offline navigation/pencilAddress/503 unavailable/x-erga-reload, KEEP_MS pruning,
// sign-out rollback, install/activate, and erga-keep message validation.
// Imported by dev/oracles/client/offline-sw-cache-laws.ts.

import offlineWorker from "../../../client/inline/offline-sw.ts";
import { KEPT_AT, keptAddress, OFFLINE_CACHE, PAGE_HEADER, pencilAddress, PF_HEADER, SIGNED_OUT } from "../../../shared/offline.ts";
import { defineOracle, pass, violation } from "../index.ts";

const APP = "https://erga.example";

type SwProtoScenario =
  | "kindBypassAndRouting"
  | "builtAndFileRedirectCache"
  | "navigationPencilUnavailableAndReload"
  | "keepPruneInstallActivate"
  | "messageErgaKeep";

async function settleMicro(n = 32): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeFakeReq(
  url: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    mode?: string;
    destination?: string;
    cache?: string;
  } = {}
): Request {
  const r = new Request(url, { method: opts.method ?? "GET", headers: opts.headers });
  if (opts.mode !== undefined) Object.defineProperty(r, "mode", { value: opts.mode, configurable: true });
  if (opts.destination !== undefined) Object.defineProperty(r, "destination", { value: opts.destination, configurable: true });
  if (opts.cache !== undefined) Object.defineProperty(r, "cache", { value: opts.cache, configurable: true });
  return r;
}

defineOracle<{ scenario: SwProtoScenario }, { scenario: SwProtoScenario }, null>({
  id: "client.offline-sw-protocol",
  owns: ["client/inline/offline-sw.ts"],
  law: {
    id: "client.offline-sw-protocol.law",
    statement:
      "offlineWorker bypasses non-GET/range/check/cross-origin/only-if-cached-cross-mode/iframe-navigate/excluded paths, serves /_erga/* cache-first, unwraps redirected /erga/* and files without caching non-/erga/ redirects or non-200/opaque answers, falls back on fetch error via keptAddress and pencilAddress (or 503 unavailable for document navigations, never for x-erga-reload), enforces sign-out rollback and 14-day KEEP_MS pruning, and validates erga-keep messages.",
    authority: "client/inline/offline-sw.ts",
  },
  histories: {
    fixed: [
      { name: "kind-bypass-and-routing", history: { scenario: "kindBypassAndRouting" } },
      { name: "built-and-file-redirect-cache", history: { scenario: "builtAndFileRedirectCache" } },
      { name: "navigation-pencil-unavailable-and-reload", history: { scenario: "navigationPencilUnavailableAndReload" } },
      { name: "keep-prune-install-activate", history: { scenario: "keepPruneInstallActivate" } },
      { name: "message-erga-keep", history: { scenario: "messageErgaKeep" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const keys = ["self", "location", "fetch", "caches", "navigator", "indexedDB"] as const;
        const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
        const savedNow = Date.now;
        let now = 1_700_000_000_000;
        Date.now = () => now;

        const cacheStore = new Map<string, Map<string, Response>>();
        let matchThrows = false;
        const openBucket = (name: string) => {
          let b = cacheStore.get(name);
          if (!b) cacheStore.set(name, (b = new Map()));
          return {
            match: async (k: string | Request) => b!.get(typeof k == "string" ? k : k.url)?.clone(),
            put: async (k: string | Request, res: Response) => {
              b!.set(typeof k == "string" ? k : k.url, res);
              if (raceSignOutOnPut) {
                raceSignOutOnPut = false;
                signedOut = true;
              }
            },
            keys: async () => [...b!.keys()].map((u) => new Request(u)),
            delete: async (k: string | Request) => b!.delete(typeof k == "string" ? k : k.url),
          };
        };
        let signedOut = false;
        let raceSignOutOnPut = false;
        let online = true;
        let skipWaitingCalls = 0;
        let claimCalls = 0;
        const fetchedReqs: Request[] = [];
        let fetchImpl: (r: Request) => Promise<Response> = async (r) =>
          new Response(`net:${new URL(r.url).pathname}`, { status: 200, statusText: "OK", headers: { "x-src": "net" } });

        Object.defineProperty(globalThis, "caches", {
          value: {
            keys: async () => [...cacheStore.keys()],
            match: async (k: string | Request, o?: { cacheName?: string }) => {
              if (matchThrows) throw new Error("cache read fail");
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
          value: { databases: async () => (signedOut ? [{ name: SIGNED_OUT }] : []) },
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, "navigator", {
          value: {
            get onLine() {
              return online;
            },
          },
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, "fetch", {
          value: async (input: Request | string) => {
            const req = input instanceof Request ? input : new Request(input);
            fetchedReqs.push(req);
            return fetchImpl(req);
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
            skipWaiting: async () => void skipWaitingCalls++,
            clients: { claim: async () => void claimCalls++ },
          },
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });

        offlineWorker();

        const fireFetch = (req: Request): { responded: Promise<Response> | null; waits: Promise<unknown>[] } => {
          let responded: Promise<Response> | null = null;
          const waits: Promise<unknown>[] = [];
          for (const fn of listeners.get("fetch") ?? []) {
            fn({
              request: req,
              respondWith: (p: Promise<Response>) => (responded = p),
              waitUntil: (p: Promise<unknown>) => waits.push(p),
            });
          }
          return { responded, waits };
        };
        const fireLifecycle = async (type: "install" | "activate") => {
          const waits: Promise<unknown>[] = [];
          for (const fn of listeners.get(type) ?? []) fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
          await Promise.all(waits);
        };
        const fireMessage = async (data: unknown) => {
          const waits: Promise<unknown>[] = [];
          for (const fn of listeners.get("message") ?? []) fn({ data, waitUntil: (p: Promise<unknown>) => waits.push(p) });
          await Promise.all(waits);
        };
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        try {
          if (plan.scenario == "kindBypassAndRouting") {
            const mustBypass: Request[] = [
              makeFakeReq(`${APP}/erga/erga.css`, { method: "POST" }),
              makeFakeReq(`${APP}/erga/erga.css`, { headers: { range: "bytes=0-10" } }),
              makeFakeReq(`${APP}/erga/erga.css`, { headers: { "x-erga-check": "1" } }),
              makeFakeReq(`${APP}/erga/erga.css`, { cache: "only-if-cached", mode: "cors" }),
              makeFakeReq("https://other.example/erga/erga.css"),
              makeFakeReq(`${APP}/api/doc`),
              makeFakeReq(`${APP}/auth/login`),
              makeFakeReq(`${APP}/mcp/rpc`),
              makeFakeReq(`${APP}/oauth/token`),
              makeFakeReq(`${APP}/tokens/1`),
              makeFakeReq(`${APP}/__erga/ping`),
              makeFakeReq(`${APP}/_edge/cb`),
              makeFakeReq(`${APP}/new`),
              makeFakeReq(`${APP}/scratch`),
              makeFakeReq(`${APP}/d/doc1/api/start`),
              makeFakeReq(`${APP}/d/doc1/export.zip`),
              makeFakeReq(`${APP}/d/doc1/export.zip`, { mode: "navigate", destination: "document" }),
              makeFakeReq(`${APP}/d/doc1/export.pdf`),
              makeFakeReq(`${APP}/d/doc1/export.pdf`, { mode: "navigate", destination: "document" }),
              makeFakeReq(`${APP}/erga-sw.js`),
              makeFakeReq(`${APP}/erga-clear`),
              makeFakeReq(`${APP}/d/doc1/files/app.js`),
              makeFakeReq(`${APP}/d/doc1/files/app.js`, { headers: { [PF_HEADER]: "0" } }),
              // Trap: iframe navigations are NEVER intercepted by offlineWorker.
              makeFakeReq(`${APP}/ada/notes`, { mode: "navigate", destination: "iframe" }),
            ];
            const bypassOk = mustBypass.every((req) => {
              const { responded, waits } = fireFetch(req);
              return responded === null && waits.length == 0;
            });
            // only-if-cached with mode: same-origin IS intercepted; raw PF file without PAGE_HEADER caches under raw URL (not keptAddress).
            const oic = fireFetch(makeFakeReq(`${APP}/erga/erga.css`, { cache: "only-if-cached", mode: "same-origin" }));
            const oicRes = oic.responded ? await oic.responded : null;
            await Promise.all(oic.waits);
            const rawUrl = `${APP}/d/doc1/files/data.json?v=1`;
            const pfRaw = fireFetch(makeFakeReq(rawUrl, { headers: { [PF_HEADER]: "1" } }));
            const pfRawRes = pfRaw.responded ? await pfRaw.responded : null;
            await Promise.all(pfRaw.waits);
            const pfRawKeyOk = !!cacheStore.get(OFFLINE_CACHE)?.has(rawUrl) && !cacheStore.get(OFFLINE_CACHE)?.has(keptAddress(rawUrl));
            // Same-origin non-navigate plain file (e.g. /favicon.ico) is intercepted as "file".
            const fav = fireFetch(makeFakeReq(`${APP}/favicon.ico`));
            const favRes = fav.responded ? await fav.responded : null;
            await Promise.all(fav.waits);
            const favOk = favRes?.status == 200 && !!cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/favicon.ico`);
            ok(
              bypassOk && oicRes?.status == 200 && pfRawRes?.status == 200 && pfRawKeyOk && favOk,
              `kind failed: bypass=${bypassOk} oic=${oicRes?.status} raw=${pfRawKeyOk} fav=${favOk}`
            );
          } else if (plan.scenario == "builtAndFileRedirectCache") {
            // /_erga/* is cache-first EVEN WHILE ONLINE: miss fetches once, second hit makes ZERO network calls.
            const builtUrl = `${APP}/_erga/viewer-a1b2.js`;
            const b1 = fireFetch(makeFakeReq(builtUrl));
            const b1Body = await (await b1.responded!).text();
            await Promise.all(b1.waits);
            const callsAfterB1 = fetchedReqs.length;
            fetchImpl = async () => new Response("changed-net", { status: 200 });
            const b2 = fireFetch(makeFakeReq(builtUrl));
            const b2Body = await (await b2.responded!).text();
            await Promise.all(b2.waits);
            const builtCacheFirst = b1Body == "net:/_erga/viewer-a1b2.js" && b2Body == b1Body && fetchedReqs.length == callsAfterB1;

            // Redirected /erga/room.js ("file" under /erga/) unwraps (!redirected) AND caches; non-200 redirected /erga/steps.js is NOT cached.
            fetchImpl = async (r) => {
              const status = new URL(r.url).pathname.endsWith("steps.js") ? 404 : 200;
              const res = new Response(`redir:${status}`, { status, statusText: status == 200 ? "OK" : "Not Found" });
              Object.defineProperty(res, "redirected", { value: true });
              return res;
            };
            const roomF = fireFetch(makeFakeReq(`${APP}/erga/room.js`));
            const roomRes = await roomF.responded!;
            await Promise.all(roomF.waits);
            const roomOk =
              !roomRes.redirected &&
              roomRes.status == 200 &&
              (await roomRes.text()) == "redir:200" &&
              cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/room.js`) === true;
            const stepsF = fireFetch(makeFakeReq(`${APP}/erga/steps.js`));
            const stepsRes = await stepsF.responded!;
            await Promise.all(stepsF.waits);
            const stepsNotCached =
              !stepsRes.redirected && stepsRes.status == 404 && !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/steps.js`);

            // Redirected non-/erga/ file (/d/doc1/files/app.js with PF_HEADER) unwraps for Firefox (!redirected) but MUST NOT cache!
            fetchImpl = async () => {
              const res = new Response("pf-redir", { status: 200 });
              Object.defineProperty(res, "redirected", { value: true });
              return res;
            };
            const pfFileUrl = `${APP}/d/doc1/files/app.js`;
            const pfF = fireFetch(makeFakeReq(pfFileUrl, { headers: { [PF_HEADER]: "1" } }));
            const pfRes = await pfF.responded!;
            await Promise.all(pfF.waits);
            const pfRedirNotCached =
              !pfRes.redirected && (await pfRes.text()) == "pf-redir" && !cacheStore.get(OFFLINE_CACHE)?.has(pfFileUrl);

            // Non-200, opaque, and redirected-opaque responses on shared & file paths must NEVER be cached or unwrapped.
            fetchImpl = async (r) => {
              const p = new URL(r.url).pathname;
              if (p.endsWith("bad.css")) return new Response("err", { status: 500 });
              const op = new Response("opaque", { status: 200 });
              Object.defineProperty(op, "type", { value: "opaque" });
              if (p.includes("redir")) Object.defineProperty(op, "redirected", { value: true });
              return op;
            };
            const s500 = fireFetch(makeFakeReq(`${APP}/erga/bad.css`));
            const s500Res = await s500.responded!;
            await Promise.all(s500.waits);
            const sOp = fireFetch(makeFakeReq(`${APP}/erga/op.css`));
            const sOpRes = await sOp.responded!;
            await Promise.all(sOp.waits);
            const sRedirOp = fireFetch(makeFakeReq(`${APP}/erga/redir-op.css`));
            const sRedirOpRes = await sRedirOp.responded!;
            await Promise.all(sRedirOp.waits);
            const fRedirOp = fireFetch(makeFakeReq(`${APP}/erga/room.js?redir-op=1`));
            const fRedirOpRes = await fRedirOp.responded!;
            await Promise.all(fRedirOp.waits);
            const noCacheBad =
              s500Res.status == 500 &&
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/bad.css`) &&
              sOpRes.type == "opaque" &&
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/op.css`) &&
              sRedirOpRes.type == "opaque" &&
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/redir-op.css`) &&
              fRedirOpRes.type == "opaque" &&
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/erga/room.js?redir-op=1`);

            // Offline SWR hit does NOT schedule background fetch when navigator.onLine is false.
            const swrUrl = `${APP}/erga/cached.css`;
            fetchImpl = async () => new Response("css-v1", { status: 200 });
            const swrSeed = fireFetch(makeFakeReq(swrUrl));
            await swrSeed.responded!;
            await Promise.all(swrSeed.waits);
            online = false;
            const callsBeforeOffSwr = fetchedReqs.length;
            const swrOff = fireFetch(makeFakeReq(swrUrl));
            const swrOffBody = await (await swrOff.responded!).text();
            await Promise.all(swrOff.waits);
            const offSwrNoNet = swrOffBody == "css-v1" && fetchedReqs.length == callsBeforeOffSwr;

            ok(
              builtCacheFirst && roomOk && stepsNotCached && pfRedirNotCached && noCacheBad && offSwrNoNet,
              `built/redir failed: built=${builtCacheFirst} room=${roomOk} steps=${stepsNotCached} pfR=${pfRedirNotCached} bad=${noCacheBad} offSwr=${offSwrNoNet}`
            );
          } else if (plan.scenario == "navigationPencilUnavailableAndReload") {
            // Document navigation miss offline -> 503 unavailable() with no-store & erga-unavailable script (not Response.error()).
            online = false;
            fetchImpl = async () => {
              throw new TypeError("offline");
            };
            const unavailF = fireFetch(makeFakeReq(`${APP}/ada/missing`, { mode: "navigate", destination: "document" }));
            const unavailRes = await unavailF.responded!;
            const unavailBody = await unavailRes.text();
            const unavailOk =
              unavailRes.status == 503 &&
              unavailRes.headers.get("cache-control") == "no-store" &&
              (unavailRes.headers.get("content-type") ?? "").includes("text/html") &&
              unavailBody.includes("erga-unavailable");

            // Non-page file offline miss returns Response.error() (not 503).
            const fileMiss = await fireFetch(makeFakeReq(`${APP}/missing.png`)).responded!;
            const fileMissError = fileMiss.type == "error";

            // Online document navigation caches under keptAddress (stripping erga-* and #hash); redirected/non-200 page is NOT cached.
            online = true;
            fetchImpl = async () => {
              const r = new Response("redir-page", { status: 200 });
              Object.defineProperty(r, "redirected", { value: true });
              return r;
            };
            const pRedir = fireFetch(makeFakeReq(`${APP}/ada/redir`, { mode: "navigate", destination: "document" }));
            await pRedir.responded!;
            await Promise.all(pRedir.waits);
            const pageRedirNotCached = !cacheStore.get(OFFLINE_CACHE)?.has(keptAddress(`${APP}/ada/redir`));

            fetchImpl = async () => new Response("<h1>Notes</h1>", { status: 200, headers: { "content-type": "text/html" } });
            const pLive = fireFetch(makeFakeReq(`${APP}/ada/notes?erga-keep=1#top`, { mode: "navigate", destination: "document" }));
            const pLiveBody = await (await pLive.responded!).text();
            await Promise.all(pLive.waits);
            const keptKey = keptAddress(`${APP}/ada/notes`);
            const pageKeptOk = pLiveBody == "<h1>Notes</h1>" && cacheStore.get(OFFLINE_CACHE)?.has(keptKey) === true;

            // Even when navigator.onLine is TRUE, a thrown fetch falls back to cached page AND to pencilAddress (?edit <-> non-edit)!
            fetchImpl = async () => {
              throw new TypeError("dropped");
            };
            const pSame = await fireFetch(makeFakeReq(`${APP}/ada/notes?erga-edit=1`, { mode: "navigate", destination: "document" }))
              .responded!;
            const pPencil = await fireFetch(makeFakeReq(`${APP}/ada/notes?edit`, { mode: "navigate", destination: "document" })).responded!;
            const fallbackSameAndPencil =
              (await pSame.text()) == "<h1>Notes</h1>" &&
              (await pPencil.text()) == "<h1>Notes</h1>" &&
              pencilAddress(keptKey) == keptAddress(`${APP}/ada/notes?edit`);

            // x-erga-reload: 1 on pf-page fails closed even when navigator.onLine is TRUE and fetch throws (never serves stale cache!).
            // Also verify pf-page is stored under keptAddress (stripping ?erga-edit=1 so offline fetch without ?erga-edit=1 hits cache!).
            fetchImpl = async () => new Response("<h1>PF1</h1>", { status: 200 });
            const pfUrl = `${APP}/d/doc1/files/index.html?erga-edit=1`;
            const pfCleanUrl = `${APP}/d/doc1/files/index.html`;
            const pfSeed = fireFetch(makeFakeReq(pfUrl, { headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1" } }));
            await pfSeed.responded!;
            await Promise.all(pfSeed.waits);
            fetchImpl = async () => {
              throw new TypeError("net drop");
            };
            const pfReloadErr = await fireFetch(
              makeFakeReq(pfUrl, { headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1", "x-erga-reload": "1" } })
            ).responded!;
            const pfNormalFallback = await fireFetch(makeFakeReq(pfCleanUrl, { headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1" } }))
              .responded!;
            // Cache read failure degrades cleanly without throwing.
            matchThrows = true;
            const cacheFailUnavail = await fireFetch(makeFakeReq(`${APP}/ada/notes`, { mode: "navigate", destination: "document" }))
              .responded!;
            matchThrows = false;
            ok(
              unavailOk &&
                fileMissError &&
                pageRedirNotCached &&
                pageKeptOk &&
                fallbackSameAndPencil &&
                pfReloadErr.type == "error" &&
                (await pfNormalFallback.text()) == "<h1>PF1</h1>" &&
                cacheFailUnavail.status == 503,
              `nav failed: unavail=${unavailOk} fm=${fileMissError} pr=${pageRedirNotCached} pk=${pageKeptOk} pen=${fallbackSameAndPencil} rel=${pfReloadErr.type}`
            );
          } else if (plan.scenario == "keepPruneInstallActivate") {
            // install -> skipWaiting; activate -> clients.claim + prune.
            await fireLifecycle("install");
            const bucket = openBucket(OFFLINE_CACHE);
            const KEEP_MS = 14 * 24 * 3600_000;
            // Seed 3 entries: expired (KEEP_MS + 1), boundary (exact KEEP_MS: kept), fresh (1000ms ago: kept).
            await bucket.put(`${APP}/old.txt`, new Response("old", { status: 200, headers: { [KEPT_AT]: String(now - KEEP_MS - 1) } }));
            await bucket.put(`${APP}/edge.txt`, new Response("edge", { status: 200, headers: { [KEPT_AT]: String(now - KEEP_MS) } }));
            await bucket.put(`${APP}/fresh.txt`, new Response("fresh", { status: 200, headers: { [KEPT_AT]: String(now - 1000) } }));
            await fireLifecycle("activate");
            const activatePrunedOk =
              skipWaitingCalls == 1 &&
              claimCalls == 1 &&
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/old.txt`) &&
              cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/edge.txt`) === true &&
              cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/fresh.txt`) === true;

            // Prune throttle: within 1 hour of last prune, keep() writes KEPT_AT and does NOT re-prune yet.
            now += 3600_000; // exact 1h (not > 3600_000): edge.txt is now KEEP_MS + 3600_000 old, still not pruned until > 3600_000!
            fetchImpl = async () => new Response("v1", { status: 200, statusText: "CustomOK", headers: { "x-hdr": "yes" } });
            const k1 = fireFetch(makeFakeReq(`${APP}/a.txt`));
            await k1.responded!;
            await Promise.all(k1.waits);
            const keptEntry = cacheStore.get(OFFLINE_CACHE)?.get(`${APP}/a.txt`);
            const stampAndThrottleOk =
              keptEntry?.headers.get(KEPT_AT) == String(now) &&
              keptEntry?.headers.get("x-hdr") == "yes" &&
              keptEntry?.statusText == "CustomOK" &&
              cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/edge.txt`) === true;

            // Past 1 hour (> 3600_000): next keep() triggers prune() and deletes expired edge.txt while keeping fresh.txt & a.txt.
            now += 1;
            const k2 = fireFetch(makeFakeReq(`${APP}/b.txt`));
            await k2.responded!;
            await Promise.all(k2.waits);
            const prunedAfterHour =
              !cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/edge.txt`) && cacheStore.get(OFFLINE_CACHE)?.has(`${APP}/a.txt`) === true;

            // Sign-out racing cache.put triggers keepWrite undo -> deletes OFFLINE_CACHE completely!
            raceSignOutOnPut = true;
            const kRace = fireFetch(makeFakeReq(`${APP}/race.txt`));
            await kRace.responded!;
            await Promise.all(kRace.waits);
            await settleMicro();
            const raceCleared = !cacheStore.has(OFFLINE_CACHE);

            ok(
              activatePrunedOk && stampAndThrottleOk && prunedAfterHour && raceCleared,
              `prune failed: act=${activatePrunedOk} stamp=${stampAndThrottleOk} hr=${prunedAfterHour} race=${raceCleared}`
            );
          } else {
            // message("erga-keep") validation, headers, bypass, cross-origin, dedup, redirect unwrap, and 200 cap.
            await fireMessage({ type: "other", page: `${APP}/ada/ignored` });
            // Malformed non-array urls/pf, non-string page, and cross-origin page must all be ignored safely.
            await fireMessage({ type: "erga-keep", page: 123, urls: "not-arr", pf: "not-arr" });
            await fireMessage({ type: "erga-keep", page: "https://evil.example/pwn" });
            const ignoredOther = fetchedReqs.length == 0;

            // Page-only erga-keep awaits one(page, true) inside e.waitUntil before fireMessage resolves.
            fetchImpl = async (r) => {
              await settleMicro(4);
              return new Response(`only:${new URL(r.url).pathname}`, { status: 200 });
            };
            await fireMessage({ type: "erga-keep", page: `${APP}/ada/only-page` });
            const onlyPageWaited =
              (await cacheStore
                .get(OFFLINE_CACHE)
                ?.get(keptAddress(`${APP}/ada/only-page`))
                ?.clone()
                .text()) == "only:/ada/only-page";

            // Pre-seed cached url & cached pf url so we prove non-page skips already-cached entries while page refreshes.
            const bucket = openBucket(OFFLINE_CACHE);
            await bucket.put(`${APP}/_erga/already.js`, new Response("old-js", { status: 200, headers: { [KEPT_AT]: String(now) } }));
            await bucket.put(
              `${APP}/d/doc1/files/cached.css`,
              new Response("old-css", { status: 200, headers: { [KEPT_AT]: String(now) } })
            );
            await bucket.put(keptAddress(`${APP}/ada/p1`), new Response("old-page", { status: 200, headers: { [KEPT_AT]: String(now) } }));

            const seenHeaders = new Map<string, Headers>();
            fetchImpl = async (r) => {
              const p = new URL(r.url).pathname;
              seenHeaders.set(p, r.headers);
              if (p == "/erga/redir.css") {
                const res = new Response("unwrapped-css", { status: 200, statusText: "OK", headers: { "content-type": "text/css" } });
                Object.defineProperty(res, "redirected", { value: true });
                return res;
              }
              if (p == "/erga/redir404.css") {
                const res = new Response("missing", { status: 404 });
                Object.defineProperty(res, "redirected", { value: true });
                return res;
              }
              if (p == "/erga/redir-op.css" || p == "/_erga/op-direct.js") {
                const res = new Response("opaque", { status: 200 });
                Object.defineProperty(res, "type", { value: "opaque" });
                if (p.includes("redir")) Object.defineProperty(res, "redirected", { value: true });
                return res;
              }
              if (p == "/d/doc1/files/redir.js") {
                const res = new Response("doc-redir", { status: 200 });
                Object.defineProperty(res, "redirected", { value: true });
                return res;
              }
              return new Response(`fresh:${p}`, { status: 200 });
            };

            await fireMessage({
              type: "erga-keep",
              page: `${APP}/ada/p1?erga-edit=1#h`,
              urls: [
                42,
                "https://evil.example/_erga/x.js",
                `${APP}/auth/secret`,
                `${APP}/d/doc1/files/raw-no-pf.js`,
                `${APP}/_erga/already.js`,
                `${APP}/_erga/op-direct.js`,
                `${APP}/_erga/new.js`,
              ],
              pf: [
                null,
                { url: 99 },
                { url: "https://evil.example/d/doc1/files/x.js" },
                { url: `${APP}/api/secret` },
                { url: `${APP}/other/path.js` },
                { url: `${APP}/d/doc1/files/cached.css` },
                { url: `${APP}/d/doc1/files/page.html?erga-edit=1`, page: true },
                { url: `${APP}/d/doc1/files/sub.js`, page: false },
                { url: `${APP}/d/doc1/files/redir.js`, page: false },
                { url: `${APP}/_erga/pf-built.js` },
                { url: `${APP}/erga/redir.css` },
                { url: `${APP}/erga/redir404.css` },
                { url: `${APP}/erga/redir-op.css` },
              ],
            });

            const c = cacheStore.get(OFFLINE_CACHE)!;
            const pageRefreshed =
              (await c
                .get(keptAddress(`${APP}/ada/p1`))
                ?.clone()
                .text()) == "fresh:/ada/p1";
            const urlsOk =
              !seenHeaders.has("/auth/secret") &&
              !seenHeaders.has("/d/doc1/files/raw-no-pf.js") &&
              !seenHeaders.has("/_erga/already.js") &&
              !c.has(`${APP}/_erga/op-direct.js`) &&
              !fetchedReqs.some((r) => r.url.includes("evil.example")) &&
              (await c.get(`${APP}/_erga/new.js`)?.clone().text()) == "fresh:/_erga/new.js";
            const pfPageHdrs = seenHeaders.get("/d/doc1/files/page.html");
            const pfSubHdrs = seenHeaders.get("/d/doc1/files/sub.js");
            const pfBuiltHdrs = seenHeaders.get("/_erga/pf-built.js");
            const pfOk =
              !seenHeaders.has("/api/secret") &&
              !seenHeaders.has("/other/path.js") &&
              !seenHeaders.has("/d/doc1/files/cached.css") &&
              pfPageHdrs?.get(PF_HEADER) == "1" &&
              pfPageHdrs?.get(PAGE_HEADER) == "1" &&
              pfPageHdrs?.get("x-erga-keep") == "1" &&
              (await c
                .get(keptAddress(`${APP}/d/doc1/files/page.html`))
                ?.clone()
                .text()) == "fresh:/d/doc1/files/page.html" &&
              pfSubHdrs?.get(PF_HEADER) == "1" &&
              pfSubHdrs?.get(PAGE_HEADER) === null &&
              (await c.get(`${APP}/d/doc1/files/sub.js`)?.clone().text()) == "fresh:/d/doc1/files/sub.js" &&
              pfBuiltHdrs?.get(PF_HEADER) === null &&
              pfBuiltHdrs?.get("x-erga-keep") == "1" &&
              (await c.get(`${APP}/_erga/pf-built.js`)?.clone().text()) == "fresh:/_erga/pf-built.js" &&
              (await c.get(`${APP}/erga/redir.css`)?.clone().text()) == "unwrapped-css" &&
              !c.has(`${APP}/erga/redir404.css`) &&
              !c.has(`${APP}/erga/redir-op.css`) &&
              !c.has(`${APP}/d/doc1/files/redir.js`);

            // 200-entry slice cap on both urls and pf.
            const beforeCap = fetchedReqs.length;
            await fireMessage({
              type: "erga-keep",
              urls: Array.from({ length: 205 }, (_, i) => `${APP}/_erga/u-${i}.js`),
              pf: Array.from({ length: 205 }, (_, i) => ({ url: `${APP}/_erga/p-${i}.js` })),
            });
            const capOk = fetchedReqs.length - beforeCap == 400;

            ok(
              ignoredOther && onlyPageWaited && pageRefreshed && urlsOk && pfOk && capOk,
              `erga-keep failed: ign=${ignoredOther} only=${onlyPageWaited} pg=${pageRefreshed} urls=${urlsOk} pf=${pfOk} cap=${capOk} delta=${fetchedReqs.length - beforeCap}`
            );
          }
        } finally {
          Date.now = savedNow;
          for (const k of keys) {
            const desc = saved[k];
            if (desc) Object.defineProperty(globalThis, k, desc);
            else delete (globalThis as Record<string, unknown>)[k];
          }
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("client.offline-sw-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("client.offline-sw-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-iframe-navigation-interception",
      law: "client.offline-sw-protocol.law",
      history: "kind-bypass-and-routing",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "iframe intercepted" } } : o)),
    },
  ],
  determinism: true,
});
